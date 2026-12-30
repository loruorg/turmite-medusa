import type {
  PaymentActions,
  PaymentSessionStatus,
} from "@medusajs/framework/types"
import type { Payment, PaymentStatus } from "@turmite/sdk"

// One invoice can have a payment in each coin that the customer selected. The first status in this
// list decides.
const PRIORITY: PaymentStatus[] = [
  "finished",
  "confirmed",
  "confirming",
  "partially_paid",
  "refunded",
]

/** The payment that decides the status of its invoice. Turmite lists the newest payment first. */
export function decidingPayment(payments: Payment[]): Payment | undefined {
  const rank = ({ payment_status: status }: Payment) => {
    const index = PRIORITY.indexOf(status)
    return index < 0 ? PRIORITY.length : index
  }
  return [...payments].sort((a, b) => rank(a) - rank(b))[0]
}

/** True when the customer sent money for the invoice and did not get it back. */
export function hasFunds(payment: Payment | undefined): boolean {
  return (
    !!payment &&
    ["finished", "confirmed", "confirming", "partially_paid"].includes(
      payment.payment_status
    )
  )
}

export function toSessionStatus(
  payment: Payment | undefined
): PaymentSessionStatus {
  if (payment?.payment_status === "finished") return "captured"
  // The order can be placed, and waits for its payment.
  if (hasFunds(payment)) return "pending_authorization"
  if (payment?.payment_status === "refunded") return "canceled"
  // An expired payment too: the invoice takes a late deposit or a new payment.
  return "requires_more"
}

export function toWebhookAction(status: PaymentStatus): PaymentActions {
  switch (status) {
    case "finished":
      return "captured"
    // Medusa places the order of the cart on this action. It is not paid then, because
    // authorizePayment answers `pending_authorization` until the payment is finished.
    case "confirming":
    case "confirmed":
    case "partially_paid":
      return "authorized"
    case "waiting":
    case "sending":
      return "pending"
    default:
      return "canceled"
  }
}
