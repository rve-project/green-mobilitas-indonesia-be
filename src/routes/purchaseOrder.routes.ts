import { Router } from "express";
import { requireAuth, requireModule } from "../middlewares/auth";
import { purchaseOrderController } from "../controllers/purchaseOrder.controller";

export const purchaseOrderRouter = Router();

purchaseOrderRouter.use(requireAuth, requireModule("pembelian"));

purchaseOrderRouter.get("/", purchaseOrderController.list);
purchaseOrderRouter.get("/:id", purchaseOrderController.get);
purchaseOrderRouter.post("/", purchaseOrderController.create);
purchaseOrderRouter.put("/:id", purchaseOrderController.update);
purchaseOrderRouter.delete("/:id", purchaseOrderController.remove);
