import { OrderRepository } from "./repository.ts";
import { OrderService } from "./service.ts";

type Req = { params: Record<string, string>; query: Record<string, string> };
type Res = { json(body: unknown): void; status(code: number): Res };

const service = new OrderService();

export async function getOrder(req: Req, res: Res) {
  try {
    res.json(await service.getOrder(req.params.id!));
  } catch {
    res.status(404).json({ error: "not found" });
  }
}

export async function cancelOrder(req: Req, res: Res) {
  res.json(await service.cancel(req.params.id!));
}

export async function searchOrders(req: Req, res: Res) {
  res.json(await new OrderRepository().searchByCustomerName(req.query.name ?? ""));
}
