import type {
  AuthorizePaymentInput,
  AuthorizePaymentOutput,
  BigNumberInput,
  CancelPaymentInput,
  CancelPaymentOutput,
  CapturePaymentInput,
  CapturePaymentOutput,
  DeletePaymentInput,
  DeletePaymentOutput,
  GetPaymentStatusInput,
  GetPaymentStatusOutput,
  InitiatePaymentInput,
  InitiatePaymentOutput,
  Logger,
  ProviderWebhookPayload,
  RefundPaymentInput,
  RefundPaymentOutput,
  RetrievePaymentInput,
  RetrievePaymentOutput,
  UpdatePaymentInput,
  UpdatePaymentOutput,
  WebhookActionResult,
} from "@medusajs/framework/types"
import {
  AbstractPaymentProvider,
  BigNumber,
  MathBN,
  MedusaError,
} from "@medusajs/framework/utils"
import {
  Turmite,
  TurmiteError,
  verifyWebhook,
  WebhookVerificationError,
  type Payment,
  type PaymentWebhook,
} from "@turmite/sdk"
import { checkOptions, returnUrl, type TurmiteOptions } from "./options"
import {
  decidingPayment,
  hasFunds,
  toSessionStatus,
  toWebhookAction,
} from "./payment-status"

const TIMEOUT_MS = 20_000
const PAYMENTS_PER_INVOICE = 100
const SIGNATURE_SECONDS = 300
const DEFAULT_DESCRIPTION = "Your order"

type Data = Record<string, unknown>

/**
 * What the payment session keeps of its invoice. Medusa merges these fields over the data that the
 * storefront sent, so each field that this provider reads later must be set here.
 */
interface InvoiceData {
  session_id: string
  invoice_id: string
  invoice_url: string
  price_amount: string
  price_currency: string
  refunded_amount: string
}

export class TurmitePaymentProvider extends AbstractPaymentProvider<TurmiteOptions> {
  static identifier = "turmite"

  private readonly options: TurmiteOptions
  private readonly logger: Logger
  private readonly client: Turmite

  static validateOptions(options: Record<string, unknown>): void {
    checkOptions(options)
  }

  constructor(container: { logger: Logger }, options: TurmiteOptions) {
    super(container, options)
    this.options = options
    this.logger = container.logger
    this.client = new Turmite({
      baseUrl: options.url.trim(),
      apiKey: options.apiKey.trim(),
      timeoutMs: TIMEOUT_MS,
      // A redirect must not take the API key to another address.
      fetch: (url, init) => fetch(url, { ...init, redirect: "manual" }),
    })
  }

  async initiatePayment(
    input: InitiatePaymentInput
  ): Promise<InitiatePaymentOutput> {
    const { data = {}, amount, currency_code: currency } = input
    // The Payment Module sets the session ID after the data of the storefront.
    const sessionId = data.session_id as string
    const invoice = await this.createInvoice(sessionId, amount, currency, data)
    return { id: invoice.invoice_id, status: "pending", data: { ...invoice } }
  }

  async updatePayment(input: UpdatePaymentInput): Promise<UpdatePaymentOutput> {
    const { data = {}, amount, currency_code: currency } = input
    const invoice = readInvoice(data)
    if (isPrice(invoice, amount, currency)) return { data }
    await this.assertNoFunds(invoice)
    const { session_id: sessionId } = invoice
    const next = await this.createInvoice(sessionId, amount, currency, data)
    return { status: "pending", data: { ...data, ...next } }
  }

  async authorizePayment(
    input: AuthorizePaymentInput
  ): Promise<AuthorizePaymentOutput> {
    return await this.readStatus(input.data)
  }

  async getPaymentStatus(
    input: GetPaymentStatusInput
  ): Promise<GetPaymentStatusOutput> {
    return await this.readStatus(input.data)
  }

  async retrievePayment(
    input: RetrievePaymentInput
  ): Promise<RetrievePaymentOutput> {
    const { data } = await this.readStatus(input.data)
    return { data }
  }

  /** Turmite has the money when a payment is finished, so there is nothing to capture. */
  async capturePayment(
    input: CapturePaymentInput
  ): Promise<CapturePaymentOutput> {
    const { status, data } = await this.readStatus(input.data)
    if (status !== "captured") {
      throw notAllowed(
        `Turmite invoice ${data.invoice_id} is not paid in full, so it cannot be captured.`
      )
    }
    return { data }
  }

  async cancelPayment(input: CancelPaymentInput): Promise<CancelPaymentOutput> {
    await this.assertNoFunds(readInvoice(input.data))
    return { data: input.data }
  }

  async deletePayment(input: DeletePaymentInput): Promise<DeletePaymentOutput> {
    // Medusa also deletes a session that got no invoice, because its creation failed.
    if (input.data?.invoice_id) {
      await this.assertNoFunds(readInvoice(input.data))
    }
    return { data: input.data }
  }

  /**
   * Turmite cannot send money back, so a person does it and Medusa records it. Medusa itself asks
   * for the rest of the money when an order is canceled or a cart cannot be completed. Then nobody
   * sent anything yet, so the refund that completes the price needs the mark in Turmite first.
   */
  async refundPayment(input: RefundPaymentInput): Promise<RefundPaymentOutput> {
    const invoice = readInvoice(input.data)
    const payment = await this.findPayment(invoice)
    const amount = toPrice(input.amount, invoice.price_currency)
    const refunded = MathBN.add(invoice.refunded_amount, amount)
    const isComplete = MathBN.gte(refunded, invoice.price_amount)
    if (isComplete && payment?.payment_status !== "refunded") {
      throw notAllowed(
        `Turmite does not send refunds. Send the money for payment ${payment?.payment_id} back yourself, select "Mark as refunded" for it in Turmite, and refund it here again.`
      )
    }
    this.logger.info(
      `Turmite: a refund of ${amount} ${invoice.price_currency} for payment ${payment?.payment_id} is recorded. Turmite did not send it.`
    )
    return { data: { ...input.data, refunded_amount: refunded.toFixed() } }
  }

  async getWebhookActionAndData(
    payload: ProviderWebhookPayload["payload"]
  ): Promise<WebhookActionResult> {
    const payment = await this.readWebhook(payload)
    // Another shop can use the same Turmite project.
    if (!payment.order_id?.startsWith("payses_")) {
      return { action: "not_supported" }
    }
    return {
      action: toWebhookAction(payment.payment_status),
      data: {
        session_id: payment.order_id,
        amount: new BigNumber(payment.price_amount),
      },
    }
  }

  private async createInvoice(
    sessionId: string,
    amount: BigNumberInput,
    currency: string,
    requested: Data
  ): Promise<InvoiceData> {
    const price = toPrice(amount, currency)
    const { webhookUrl, successUrl, cancelUrl, description } = this.options
    try {
      const invoice = await this.client.createInvoice({
        price_amount: price,
        price_currency: currency.toLowerCase(),
        order_id: sessionId,
        order_description: description ?? DEFAULT_DESCRIPTION,
        ipn_callback_url: webhookUrl,
        success_url: returnUrl(requested.success_url, successUrl),
        cancel_url: returnUrl(requested.cancel_url, cancelUrl),
      })
      return {
        session_id: sessionId,
        invoice_id: invoice.id,
        invoice_url: invoice.invoice_url,
        price_amount: price,
        price_currency: currency.toLowerCase(),
        refunded_amount: "0",
      }
    } catch (error) {
      this.logFailure(`the invoice for session ${sessionId} failed`, error)
      throw new MedusaError(
        MedusaError.Types.UNEXPECTED_STATE,
        "The crypto payment could not start. Try again, or select a different payment method."
      )
    }
  }

  /** The status of a session, from its invoice in Turmite. */
  private async readStatus(
    input: Data | undefined
  ): Promise<{ status: AuthorizePaymentOutput["status"]; data: Data }> {
    const invoice = readInvoice(input)
    const payment = await this.findPayment(invoice)
    const data = { ...input, ...describe(payment) }
    if (
      payment &&
      !isPrice(invoice, payment.price_amount, payment.price_currency)
    ) {
      this.logger.error(
        `Turmite: the price of payment ${payment.payment_id} does not agree with session ${invoice.session_id}. Examine the payment in the Turmite dashboard.`
      )
      return { status: "error", data }
    }
    return { status: toSessionStatus(payment), data }
  }

  private async findPayment(
    invoice: InvoiceData
  ): Promise<Payment | undefined> {
    try {
      const { data } = await this.client.listPayments({
        invoiceId: invoice.invoice_id,
        limit: PAYMENTS_PER_INVOICE,
      })
      return decidingPayment(data)
    } catch (error) {
      this.logFailure(`invoice ${invoice.invoice_id} could not be read`, error)
      throw new MedusaError(
        MedusaError.Types.UNEXPECTED_STATE,
        "The status of the crypto payment is not available now. Try again in a minute."
      )
    }
  }

  private async assertNoFunds(invoice: InvoiceData): Promise<void> {
    if (hasFunds(await this.findPayment(invoice))) {
      // The storefront can show this text to the customer.
      throw notAllowed(
        "The crypto payment for this order already received money, so it cannot be replaced or canceled.",
        MedusaError.Codes.PAYMENT_SESSION_ALREADY_PAID
      )
    }
  }

  /** The payment in a webhook, after the check of its signature. */
  private async readWebhook(
    payload: ProviderWebhookPayload["payload"]
  ): Promise<Payment | PaymentWebhook> {
    try {
      return await this.verify(payload)
    } catch (error) {
      if (!isTooOld(error)) throw refusal(error)
    }
    // The queue of Medusa can hold a webhook for longer than its signature is valid, for example
    // while the worker is down. An old body can be a replay, so only its payment ID is used.
    try {
      const { payment_id: paymentId } = await this.verify(payload, Infinity)
      return await this.client.getPayment(paymentId)
    } catch (error) {
      throw refusal(error)
    }
  }

  private async verify(
    { rawData, headers }: ProviderWebhookPayload["payload"],
    toleranceSeconds = SIGNATURE_SECONDS
  ): Promise<PaymentWebhook> {
    return await verifyWebhook<PaymentWebhook>(
      rawData,
      headers as Record<string, string>,
      this.options.ipnSecret.trim(),
      { toleranceSeconds }
    )
  }

  private logFailure(what: string, error: unknown): void {
    const reason =
      error instanceof TurmiteError
        ? `${error.message} (HTTP ${error.status}, ${error.code})`
        : String(error)
    this.logger.error(`Turmite: ${what}: ${reason}`)
  }
}

function readInvoice(data: Data | undefined): InvoiceData {
  if (!data?.invoice_id) {
    throw new MedusaError(
      MedusaError.Types.INVALID_DATA,
      "The payment session has no Turmite invoice. Create a new payment session."
    )
  }
  return data as unknown as InvoiceData
}

/** The amount with the decimals of its currency. A total in Medusa can have more, for example after tax. */
function toPrice(amount: BigNumberInput, currency: string): string {
  const format = { style: "currency", currency } as const
  const { maximumFractionDigits: decimals } = new Intl.NumberFormat(
    "en",
    format
  ).resolvedOptions()
  return MathBN.convert(amount).toFixed(decimals ?? 2)
}

function isPrice(
  invoice: InvoiceData,
  amount: BigNumberInput,
  currency: string
): boolean {
  return (
    invoice.price_currency === currency.toLowerCase() &&
    invoice.price_amount === toPrice(amount, currency)
  )
}

/** The fields of a payment that help a merchant in the Medusa Admin. The storefront sees them too. */
function describe(payment: Payment | undefined): Data {
  if (!payment) return {}
  return {
    payment_id: String(payment.payment_id),
    payment_status: payment.payment_status,
    payment_url: payment.payment_url,
    pay_currency: payment.pay_currency,
    pay_amount: payment.pay_amount,
    actually_paid: payment.actually_paid,
    payin_hash: payment.payin_hash,
  }
}

function isTooOld(error: unknown): boolean {
  return (
    error instanceof WebhookVerificationError &&
    error.code === "timestamp_out_of_range"
  )
}

function refusal(error: unknown): unknown {
  if (!(error instanceof WebhookVerificationError)) return error
  return new MedusaError(
    MedusaError.Types.UNAUTHORIZED,
    `Turmite: a webhook was refused. ${error.message}. Check that \`ipnSecret\` is the IPN secret of the project.`
  )
}

function notAllowed(message: string, code?: string): MedusaError {
  return new MedusaError(MedusaError.Types.NOT_ALLOWED, message, code)
}
