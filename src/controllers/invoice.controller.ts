import { Request, Response } from "express";
import { SqliteStore } from "../utils/sqliteStore";
import { generateKode } from "../utils/kodeGenerator";
import { Invoice, InvoiceItem, PajakSetting, Satuan, StatusInvoice, StatusPekerjaan, StatusPembayaran } from "../models/types";
import { ApiError } from "../middlewares/errorHandler";
import { barangStore } from "./barang.controller";
import { jasaStore } from "./jasa.controller";
import { pajakSettings } from "./pengaturan.controller";
import { hitungTotalSetelahDiskon } from "../utils/diskon";

export const invoiceStore = new SqliteStore<Invoice>("invoice");
const store = invoiceStore;

const VALID_STATUS: StatusInvoice[] = ["selesai", "draft", "dibatalkan"];
const VALID_STATUS_PEKERJAAN: StatusPekerjaan[] = [
  "antrian",
  "dikerjakan",
  "inden_part",
  "pending_part",
  "part_susulan",
  "selesai",
  "diterima_customer",
  "menunggu_sparepart",
  "belum_selesai",
];

/** Validates and builds item snapshots WITHOUT touching stock, so callers can fail before mutating anything. */
async function buildItems(rawItems: unknown): Promise<InvoiceItem[]> {
  if (!Array.isArray(rawItems) || rawItems.length === 0) {
    throw new ApiError(400, "items tidak boleh kosong");
  }

  const result: InvoiceItem[] = [];
  for (const raw of rawItems) {
    const input = raw as {
      tipe?: string;
      itemId?: string;
      qty?: number;
      diskonTipe?: "persen" | "rupiah";
      diskonPersen?: number;
      diskonRp?: number;
      hargaSatuan?: number;
      lokasi?: string;
      satuan?: string;
    };
    if ((input.tipe !== "barang" && input.tipe !== "jasa") || !input.itemId) {
      throw new ApiError(400, "Setiap item harus memiliki tipe (barang/jasa) dan itemId");
    }

    const qty = Number(input.qty) || 1;
    const diskonTipe: "persen" | "rupiah" = input.diskonTipe === "rupiah" ? "rupiah" : "persen";
    const diskonPersen = Number(input.diskonPersen) || 0;
    const diskonRp = Number(input.diskonRp) || 0;
    const hargaOverride = Number(input.hargaSatuan) > 0 ? Number(input.hargaSatuan) : undefined;
    if (input.tipe === "barang") {
      const barang = await barangStore.findById(input.itemId);
      if (!barang) throw new ApiError(400, `Barang dengan id ${input.itemId} tidak ditemukan`);
      const satuan = input.satuan || barang.satuan;
      result.push({
        tipe: "barang",
        itemId: barang.id,
        nama: barang.nama,
        kode: barang.kode,
        satuan,
        qty,
        hargaSatuan: hargaOverride ?? barang.hargaJual,
        diskonTipe,
        diskonPersen,
        diskonRp,
        // Lokasi used to be optional here, and a barang line saved without one only reduced the
        // flat `stok` -- leaving Stok per Lokasi (what Stok Opname shows) permanently higher.
        lokasi: input.lokasi || defaultLokasiOf(barang.stokLokasi, satuan),
      });
      continue;
    }

    const jasa = await jasaStore.findById(input.itemId);
    if (!jasa) throw new ApiError(400, `Jasa dengan id ${input.itemId} tidak ditemukan`);
    result.push({
      tipe: "jasa",
      itemId: jasa.id,
      nama: jasa.nama,
      kode: jasa.kode,
      qty,
      hargaSatuan: hargaOverride ?? jasa.harga,
      diskonTipe,
      diskonPersen,
      diskonRp,
    });
  }
  return result;
}

/** The location a barang line should draw from when the caller didn't pick one: wherever the
 * most stock of that unit is recorded. Undefined if the barang has no entry for that unit, in
 * which case there's nothing per-location to subtract from anyway. */
function defaultLokasiOf(stokLokasi: { satuan: string; lokasi: string; jumlah: number }[], satuan: string) {
  const entries = stokLokasi.filter((sl) => sl.satuan === satuan);
  if (entries.length === 0) return undefined;
  return entries.reduce((best, sl) => (sl.jumlah > best.jumlah ? sl : best)).lokasi;
}

/** Bumps stokLokasi[lokasi+satuan] by delta (negative to subtract), creating the entry if it
 * doesn't exist yet (only when delta is positive -- subtracting from a location that was never
 * recorded is a safe no-op rather than going negative). Mirrors pembelian.controller.ts's helper
 * of the same name. */
export function adjustStokLokasi(
  stokLokasi: { satuan: Satuan; lokasi: string; rak?: string; jumlah: number; stokMinimum?: number; stokMaksimum?: number }[],
  lokasi: string,
  satuan: string,
  delta: number
) {
  const idx = stokLokasi.findIndex((sl) => sl.lokasi === lokasi && sl.satuan === satuan);
  if (idx === -1) {
    if (delta <= 0) return stokLokasi;
    return [...stokLokasi, { satuan: satuan as Satuan, lokasi, jumlah: delta }];
  }
  return stokLokasi.map((sl, i) => (i === idx ? { ...sl, jumlah: Math.max(0, sl.jumlah + delta) } : sl));
}

async function resolveItems(rawItems: unknown): Promise<InvoiceItem[]> {
  const result = await buildItems(rawItems);
  for (const item of result) {
    if (item.tipe === "barang") {
      await barangStore.updateWithLock(item.itemId, (current) => ({
        // Floored at 0 -- same as adjustStokLokasi's own per-location math just below.
        // Without this, selling more than what's on record (stale/incomplete historical
        // stock, concurrent sales, etc.) pushed the flat total negative while the
        // per-location figure stayed floored, permanently desyncing the two.
        stok: Math.max(0, current.stok - item.qty),
        stokLokasi: item.lokasi && item.satuan ? adjustStokLokasi(current.stokLokasi, item.lokasi, item.satuan, -item.qty) : current.stokLokasi,
      }));
    }
  }
  return result;
}

/** Applies the net stock delta between an invoice's old and new item lists, per (barang, lokasi,
 * satuan) combination, one lock per affected barang. */
async function applyStockDelta(oldItems: InvoiceItem[], newItems: InvoiceItem[]) {
  const byItem = new Map<string, Map<string, { lokasi: string; satuan: string; delta: number }>>();

  function addDelta(item: InvoiceItem, sign: 1 | -1) {
    if (item.tipe !== "barang" || !item.lokasi || !item.satuan) return;
    const locMap = byItem.get(item.itemId) ?? new Map<string, { lokasi: string; satuan: string; delta: number }>();
    const key = `${item.lokasi}::${item.satuan}`;
    const existing = locMap.get(key) ?? { lokasi: item.lokasi, satuan: item.satuan, delta: 0 };
    existing.delta += sign * item.qty;
    locMap.set(key, existing);
    byItem.set(item.itemId, locMap);
  }

  for (const old of oldItems) addDelta(old, -1);
  for (const next of newItems) addDelta(next, 1);

  const deltaQty = new Map<string, number>();
  for (const old of oldItems) {
    if (old.tipe === "barang") deltaQty.set(old.itemId, (deltaQty.get(old.itemId) ?? 0) - old.qty);
  }
  for (const next of newItems) {
    if (next.tipe === "barang") deltaQty.set(next.itemId, (deltaQty.get(next.itemId) ?? 0) + next.qty);
  }

  const affectedItemIds = new Set([...deltaQty.keys(), ...byItem.keys()]);
  for (const itemId of affectedItemIds) {
    const totalDelta = deltaQty.get(itemId) ?? 0;
    const locMap = byItem.get(itemId);
    const deltas = locMap ? Array.from(locMap.values()).filter((d) => d.delta !== 0) : [];
    if (totalDelta === 0 && deltas.length === 0) continue;
    await barangStore.updateWithLock(itemId, (current) => {
      let stokLokasi = current.stokLokasi;
      for (const d of deltas) {
        stokLokasi = adjustStokLokasi(stokLokasi, d.lokasi, d.satuan, -d.delta);
      }
      return { stok: Math.max(0, current.stok - totalDelta), stokLokasi };
    });
  }
}

function roundToNearest(value: number, step: number) {
  if (!step) return value;
  return Math.round(value / step) * step;
}

function computeTotals(items: InvoiceItem[], potonganPersen: number, potonganRp: number, pajak: PajakSetting, bebasPpn: boolean) {
  const subtotal = items.reduce(
    (sum, item) =>
      sum + hitungTotalSetelahDiskon(item.qty * item.hargaSatuan, item.diskonTipe, item.diskonPersen, item.diskonRp ?? 0),
    0
  );
  // Mirrors retur.controller.ts's computeTotals: percent off first, then a flat rupiah
  // amount off the result -- the two stack instead of being an either/or choice.
  const dpp = Math.max(subtotal * (1 - potonganPersen / 100) - potonganRp, 0);
  const pajakPersen = !bebasPpn && pajak.aktif ? pajak.persentase : 0;
  const pajakNominal = roundToNearest(dpp * (pajakPersen / 100), pajak.pembulatan);
  const total = dpp + pajakNominal;
  return { subtotal, dpp, pajakPersen, pajak: pajakNominal, total };
}

export function computeStatusPembayaran(total: number, dibayar: number): StatusPembayaran {
  if (total <= 0) return "lunas";
  if (dibayar <= 0) return "belum_dibayar";
  if (dibayar >= total) return "lunas";
  return "dibayar_setengah";
}

export function invoiceNetTotal(invoice: Invoice): number {
  return Math.max(0, invoice.total - (invoice.returTotal ?? 0));
}

export const invoiceController = {
  async list(_req: Request, res: Response) {
    res.json(await store.findAll());
  },

  async get(req: Request, res: Response) {
    const item = await store.findById(String(req.params.id));
    if (!item) throw new ApiError(404, "Invoice tidak ditemukan");
    res.json(item);
  },

  async create(req: Request, res: Response) {
    const {
      pelangganId,
      kendaraanIds,
      kilometer,
      tanggal,
      items,
      status,
      statusPekerjaan,
      dibayar,
      jatuhTempoHari,
      jatuhTempo: jatuhTempoOverride,
      syaratPembayaran,
      metodePembayaran,
      catatan,
      keluhan,
      potonganPersen,
      potonganRp,
      bebasPpn,
    } = req.body;
    if (!pelangganId) throw new ApiError(400, "pelangganId wajib diisi");

    const resolvedItems = await resolveItems(items);
    const potongan = Number(potonganPersen) || 0;
    const potonganNominal = Number(potonganRp) || 0;
    const isBebasPpn = Boolean(bebasPpn);
    const { subtotal, dpp, pajakPersen, pajak, total } = computeTotals(
      resolvedItems,
      potongan,
      potonganNominal,
      await pajakSettings.get(),
      isBebasPpn
    );
    const paid = Number(dibayar) || 0;

    const tanggalInvoice = tanggal || new Date().toISOString();
    let jatuhTempo: string;
    if (jatuhTempoOverride) {
      jatuhTempo = new Date(jatuhTempoOverride).toISOString();
    } else {
      const hariTempo = jatuhTempoHari === undefined ? 30 : Number(jatuhTempoHari);
      jatuhTempo = new Date(new Date(tanggalInvoice).getTime() + hariTempo * 24 * 60 * 60 * 1000).toISOString();
    }

    const item = await store.create({
      kode: generateKode(
        "SL",
        (await store.findAll()).map((i) => i.kode)
      ),
      pelangganId,
      kendaraanIds: Array.isArray(kendaraanIds) ? kendaraanIds.filter((id) => typeof id === "string") : undefined,
      kilometer: Number(kilometer) > 0 ? Number(kilometer) : undefined,
      tanggal: tanggalInvoice,
      jatuhTempo,
      syaratPembayaran: syaratPembayaran || undefined,
      metodePembayaran: metodePembayaran || undefined,
      catatan: catatan || undefined,
      keluhan: keluhan || undefined,
      items: resolvedItems,
      potonganPersen: potongan,
      potonganRp: potonganNominal,
      subtotal,
      dpp,
      bebasPpn: isBebasPpn,
      pajakPersen,
      pajak,
      total,
      dibayar: paid,
      status: status && VALID_STATUS.includes(status) ? status : "selesai",
      statusPekerjaan:
        statusPekerjaan && VALID_STATUS_PEKERJAAN.includes(statusPekerjaan) ? statusPekerjaan : "selesai",
      statusPembayaran: computeStatusPembayaran(total, paid),
      createdAt: new Date().toISOString(),
    });
    res.status(201).json(item);
  },

  async update(req: Request, res: Response) {
    const existing = await store.findById(String(req.params.id));
    if (!existing) throw new ApiError(404, "Invoice tidak ditemukan");

    const { status, statusPekerjaan, dibayar, items, potonganPersen, potonganRp, bebasPpn, ...rest } = req.body;
    const patch: Partial<Invoice> = { ...rest };

    if (status !== undefined) {
      if (!VALID_STATUS.includes(status)) {
        throw new ApiError(400, `status harus salah satu dari: ${VALID_STATUS.join(", ")}`);
      }
      patch.status = status;
    }

    if (statusPekerjaan !== undefined) {
      if (!VALID_STATUS_PEKERJAAN.includes(statusPekerjaan)) {
        throw new ApiError(400, `statusPekerjaan harus salah satu dari: ${VALID_STATUS_PEKERJAAN.join(", ")}`);
      }
      patch.statusPekerjaan = statusPekerjaan;
    }

    let netTotal = invoiceNetTotal(existing);
    const bebasPpnEfektif = bebasPpn !== undefined ? Boolean(bebasPpn) : existing.bebasPpn ?? false;

    if (items !== undefined) {
      // Validate/build the new item list BEFORE touching any stock, so a bad itemId can't leave stock half-adjusted.
      const newItems = await buildItems(items);
      const potongan = potonganPersen !== undefined ? Number(potonganPersen) || 0 : existing.potonganPersen ?? 0;
      const potonganNominal = potonganRp !== undefined ? Number(potonganRp) || 0 : existing.potonganRp ?? 0;
      const { subtotal, dpp, pajakPersen, pajak, total } = computeTotals(
        newItems,
        potongan,
        potonganNominal,
        await pajakSettings.get(),
        bebasPpnEfektif
      );

      await applyStockDelta(existing.items, newItems);

      patch.items = newItems;
      patch.potonganPersen = potongan;
      patch.potonganRp = potonganNominal;
      patch.subtotal = subtotal;
      patch.dpp = dpp;
      patch.bebasPpn = bebasPpnEfektif;
      patch.pajakPersen = pajakPersen;
      patch.pajak = pajak;
      patch.total = total;
      netTotal = Math.max(0, total - (existing.returTotal ?? 0));
    } else {
      if (potonganPersen !== undefined) patch.potonganPersen = Number(potonganPersen) || 0;
      if (potonganRp !== undefined) patch.potonganRp = Number(potonganRp) || 0;
      if (bebasPpn !== undefined) patch.bebasPpn = bebasPpnEfektif;
    }

    if (dibayar !== undefined) {
      patch.dibayar = Number(dibayar) || 0;
      patch.statusPembayaran = computeStatusPembayaran(netTotal, patch.dibayar);
    } else if (items !== undefined) {
      patch.statusPembayaran = computeStatusPembayaran(netTotal, existing.dibayar);
    }

    const item = await store.update(existing.id, patch);
    res.json(item);
  },

  async remove(req: Request, res: Response) {
    const existing = await store.findById(String(req.params.id));
    if (!existing) throw new ApiError(404, "Invoice tidak ditemukan");

    if ((existing.returTotal ?? 0) > 0) {
      throw new ApiError(400, "Invoice ini memiliki retur penjualan dan tidak bisa dihapus.");
    }

    // Deleting an invoice reverses its stock deduction so barang counts stay correct, even
    // if it was already paid -- the payment record itself is left as-is (not deleted), so
    // it'll look orphaned if the invoice is recreated with a different id.
    for (const item of existing.items) {
      if (item.tipe === "barang") {
        await barangStore.updateWithLock(item.itemId, (current) => ({
          stok: current.stok + item.qty,
          stokLokasi: item.lokasi && item.satuan ? adjustStokLokasi(current.stokLokasi, item.lokasi, item.satuan, item.qty) : current.stokLokasi,
        }));
      }
    }

    const deleted = await store.delete(existing.id);
    if (!deleted) throw new ApiError(404, "Invoice tidak ditemukan");
    res.status(204).send();
  },
};
