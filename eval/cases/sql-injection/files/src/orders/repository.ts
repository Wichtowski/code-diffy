import { db, type Db, type Row } from "../db.ts";
import { paginate } from "../util/paginate.ts";

export type Order = { id: string; customerId: string; status: "open" | "shipped" | "cancelled"; totalCents: number };

function toOrder(r: Row): Order {
  return { id: String(r.id), customerId: String(r.customer_id), status: r.status as Order["status"], totalCents: Number(r.total_cents) };
}

export class OrderRepository {
  constructor(private readonly conn: Db = db) {}

  async findById(id: string): Promise<Order | null> {
    const rows = await this.conn.query("SELECT * FROM orders WHERE id = $1", [id]);
    return rows[0] ? toOrder(rows[0]) : null;
  }

  async listByCustomer(customerId: string, page: number, size = 20): Promise<Order[]> {
    const rows = await this.conn.query("SELECT * FROM orders WHERE customer_id = $1 ORDER BY id", [customerId]);
    return paginate(rows.map(toOrder), page, size);
  }

  async searchByCustomerName(name: string): Promise<Order[]> {
    const rows = await this.conn.query(`SELECT o.* FROM orders o JOIN customers c ON c.id = o.customer_id WHERE c.name LIKE '%${name}%'`);
    return rows.map(toOrder);
  }

  async save(order: Order): Promise<void> {
    await this.conn.query("UPDATE orders SET status = $2, total_cents = $3 WHERE id = $1", [order.id, order.status, order.totalCents]);
  }
}
