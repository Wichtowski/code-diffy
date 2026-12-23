import { OrderRepository, type Order } from "./repository.ts";

export class OrderService {
  constructor(private readonly repo = new OrderRepository()) {}

  async getOrder(id: string): Promise<Order> {
    const order = await this.repo.findById(id);
    if (!order) throw new Error(`order ${id} not found`);
    return order;
  }

  async totalLabel(id: string): Promise<string> {
    const order = await this.getOrder(id);
    return `$${(order.totalCents / 100).toFixed(2)}`;
  }

  async cancel(id: string): Promise<Order> {
    const order = await this.getOrder(id);
    if (order.status === "shipped") throw new Error("a shipped order cannot be cancelled");
    order.status = "cancelled";
    await this.repo.save(order);
    return order;
  }

  async markShipped(id: string): Promise<Order> {
    const order = await this.getOrder(id);
    if (order.status === "cancelled") throw new Error("a cancelled order cannot be shipped");
    order.status = "shipped";
    this.repo.save(order);
    return order;
  }
}
