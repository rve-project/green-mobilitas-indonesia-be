import { Request, Response } from "express";
import { SqliteStore } from "../utils/sqliteStore";
import { generateKode } from "../utils/kodeGenerator";
import { PajakSetting, PurchaseOrder, PurchaseOrderItem, StatusPurchaseOrder } from "../models/types";
import { ApiError } from "../middlewares/errorHandler";
import { pajakSettings } from "./pengaturan.controller";
import { hitungTotalSetelahDiskon } from "../utils/diskon";

export const purchaseOrderStore = new SqliteStore<PurchaseOrder>("purchase_order");
const store = purchaseOrderStore;

const VALID_STATUS: StatusPurchaseOrder[] = ["draft", "terbit", "dibatalkan"];

/** No stock/catalog lookup at all -- unlike Pembelian, a PO/SPK line is a free-text description
 * of whatever is being ordered from the external vendor (goods or a service), never tied to the
 * internal Barang/Jasa master and never affecting stock. */
function buildItems(rawItems: unknown): PurchaseOrderItem[] {
  if (!Array.isArray(rawItems) || rawItems.length === 0) {
    throw new ApiError(400, "items tidak boleh kosong");
  }

  return rawItems.map((raw) => {
    const input = raw as {
      deskripsi?: string;
      qty?: number;
      satuan?: string;
      hargaSatuan?: number;
      diskonTipe?: "persen" | "rupiah";
      diskonPersen?: number;
      diskonRp?: number;
    };
    if (!input.deskripsi) throw new ApiError(400, "Setiap item harus memiliki deskripsi");

    return {
      deskripsi: input.deskripsi,
      qty: Number(input.qty) || 1,
      satuan: input.satuan || "PCS",
      hargaSatuan: Number(input.hargaSatuan) || 0,
      diskonTipe: input.diskonTipe === "rupiah" ? "rupiah" : "persen",
      diskonPersen: Number(input.diskonPersen) || 0,
      diskonRp: Number(input.diskonRp) || 0,
    };
  });
}

function computeTotals(items: PurchaseOrderItem[], pajak: PajakSetting) {
  const subtotal = items.reduce(
    (sum, item) => sum + hitungTotalSetelahDiskon(item.qty * item.hargaSatuan, item.diskonTipe, item.diskonPersen, item.diskonRp ?? 0),
    0
  );
  const pajakPersen = pajak.aktif ? pajak.persentase : 0;
  const pajakNominal = pajak.pembulatan ? Math.round((subtotal * (pajakPersen / 100)) / pajak.pembulatan) * pajak.pembulatan : subtotal * (pajakPersen / 100);
  return { subtotal, pajakPersen, pajak: pajakNominal, total: subtotal + pajakNominal };
}

export const purchaseOrderController = {
  async list(_req: Request, res: Response) {
    res.json(await store.findAll());
  },

  async get(req: Request, res: Response) {
    const item = await store.findById(String(req.params.id));
    if (!item) throw new ApiError(404, "Purchase Order tidak ditemukan");
    res.json(item);
  },

  async create(req: Request, res: Response) {
    const {
      tanggalTerbit,
      targetSelesai,
      refPenawaran,
      supplierId,
      namaMitra,
      alamatMitra,
      kontakMitra,
      upJabatan,
      kendaraanId,
      lokasiKerja,
      items,
      catatan,
      status,
    } = req.body;
    if (!namaMitra) throw new ApiError(400, "namaMitra wajib diisi");

    const builtItems = buildItems(items);
    const { subtotal, pajakPersen, pajak, total } = computeTotals(builtItems, await pajakSettings.get());

    const item = await store.create({
      kode: generateKode(
        "PO",
        (await store.findAll()).map((i) => i.kode)
      ),
      tanggalTerbit: tanggalTerbit || new Date().toISOString(),
      targetSelesai: targetSelesai || undefined,
      refPenawaran: refPenawaran || undefined,
      supplierId: supplierId || undefined,
      namaMitra,
      alamatMitra: alamatMitra || undefined,
      kontakMitra: kontakMitra || undefined,
      upJabatan: upJabatan || undefined,
      kendaraanId: kendaraanId || undefined,
      lokasiKerja: lokasiKerja || undefined,
      items: builtItems,
      catatan: catatan || undefined,
      subtotal,
      pajakPersen,
      pajak,
      total,
      status: status && VALID_STATUS.includes(status) ? status : "draft",
      createdAt: new Date().toISOString(),
    });
    res.status(201).json(item);
  },

  async update(req: Request, res: Response) {
    const existing = await store.findById(String(req.params.id));
    if (!existing) throw new ApiError(404, "Purchase Order tidak ditemukan");

    const { status, items, ...rest } = req.body;
    const patch: Partial<PurchaseOrder> = { ...rest };

    if (status !== undefined) {
      if (!VALID_STATUS.includes(status)) {
        throw new ApiError(400, `status harus salah satu dari: ${VALID_STATUS.join(", ")}`);
      }
      patch.status = status;
    }

    if (items !== undefined) {
      const newItems = buildItems(items);
      const { subtotal, pajakPersen, pajak, total } = computeTotals(newItems, await pajakSettings.get());
      patch.items = newItems;
      patch.subtotal = subtotal;
      patch.pajakPersen = pajakPersen;
      patch.pajak = pajak;
      patch.total = total;
    }

    const item = await store.update(existing.id, patch);
    res.json(item);
  },

  async remove(req: Request, res: Response) {
    const deleted = await store.delete(String(req.params.id));
    if (!deleted) throw new ApiError(404, "Purchase Order tidak ditemukan");
    res.status(204).send();
  },
};
