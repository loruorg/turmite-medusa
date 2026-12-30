// Tests the build (`npm run build`) against a stand-in for the Turmite API.

import assert from "node:assert/strict"
import { createHmac } from "node:crypto"
import { readFileSync } from "node:fs"
import { createServer } from "node:http"
import { after, before, beforeEach, test } from "node:test"

import providerModule from "../.medusa/server/src/providers/turmite/index.js"

const [Provider] = providerModule.default.services
const vectors = JSON.parse(
  readFileSync(new URL("./fixtures/signatures.json", import.meta.url), "utf8")
)
const { secret } = vectors[0]

let server
let options
let requests
let answers
const logs = []
const log = (level) => (message) => logs.push(`${level} ${message}`)
const logger = { info: log("info"), warn: log("warn"), error: log("error") }

before(async () => {
  server = createServer(async (request, response) => {
    let body = ""
    for await (const chunk of request) body += chunk
    const { pathname, searchParams } = new URL(request.url, "http://x")
    const route = `${request.method} ${pathname}`
    requests.push({ route, searchParams, headers: request.headers, body })
    const [status, answer, headers] = answers[route] ?? [404, {}]
    response.writeHead(status, headers).end(JSON.stringify(answer))
  })
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve))
  options = {
    url: `http://127.0.0.1:${server.address().port}/pay/`,
    apiKey: "tm_key",
    ipnSecret: secret,
    webhookUrl: "https://api.example.com/hooks/payment/turmite_turmite",
    successUrl: "https://shop.example.com/crypto/return",
    cancelUrl: "https://shop.example.com/checkout",
  }
})
after(() => server.close())
beforeEach(() => {
  requests = []
  logs.length = 0
  answers = {
    "POST /pay/v1/invoice": [
      201,
      { id: "4522625843", invoice_url: "https://pay.example.com/i/abc" },
    ],
  }
})

const provider = () => new Provider({ logger }, options)
const session = {
  session_id: "payses_1",
  invoice_id: "4522625843",
  invoice_url: "https://pay.example.com/i/abc",
  price_amount: "49.90",
  price_currency: "eur",
  refunded_amount: "0",
}
const payment = (status, more = {}) => ({
  payment_id: 5077125051,
  payment_status: status,
  order_id: "payses_1",
  price_amount: 49.9,
  price_currency: "eur",
  ...more,
})
const withPayments = (...payments) => {
  answers["GET /pay/v1/payment"] = [200, { data: payments }]
}

test("options: names the one that is missing or wrong", () => {
  Provider.validateOptions(options)
  for (const name of [
    "url",
    "apiKey",
    "ipnSecret",
    "webhookUrl",
    "successUrl",
    "cancelUrl",
  ]) {
    for (const value of [undefined, "", " "]) {
      const check = () =>
        Provider.validateOptions({ ...options, [name]: value })
      assert.throws(check, new RegExp(`\`${name}\``))
    }
  }
  const check = () => Provider.validateOptions({ ...options, url: "ftp://x" })
  assert.throws(check, /`url` must be a URL/)
})

test("initiatePayment: creates an invoice for the session", async () => {
  const result = await provider().initiatePayment({
    amount: 49.9,
    currency_code: "EUR",
    data: {
      session_id: "payses_1",
      invoice_id: "1",
      price_amount: "0.01",
      refunded_amount: "-100",
      success_url: "https://shop.example.com/de/return",
      cancel_url: "https://evil.example.com/",
    },
  })
  assert.deepEqual(result, {
    id: "4522625843",
    status: "pending",
    data: session,
  })
  const [{ headers, body }] = requests
  assert.equal(headers["x-api-key"], "tm_key")
  assert.deepEqual(JSON.parse(body), {
    price_amount: "49.90",
    price_currency: "eur",
    order_id: "payses_1",
    order_description: "Your order",
    ipn_callback_url: options.webhookUrl,
    success_url: "https://shop.example.com/de/return",
    cancel_url: options.cancelUrl,
  })
})

test("initiatePayment: rounds the price to the decimals of its currency", async () => {
  const price = async (amount, currency_code) => {
    const input = { amount, currency_code, data: { session_id: "payses_1" } }
    return (await provider().initiatePayment(input)).data.price_amount
  }
  assert.equal(await price("10.333333333333333333", "usd"), "10.33")
  assert.equal(await price(10.335, "usd"), "10.34")
  assert.equal(await price(1500, "jpy"), "1500")
  assert.equal(await price("1.2345", "kwd"), "1.235")
})

test("initiatePayment: tells the customer nothing about the cause, and logs it", async () => {
  const start = () =>
    provider().initiatePayment({
      amount: 1,
      currency_code: "eur",
      data: { session_id: "payses_1" },
    })
  const error = {
    status: false,
    statusCode: 401,
    code: "AUTH_REQUIRED",
    message: "Invalid API key.",
  }
  answers["POST /pay/v1/invoice"] = [401, error]
  await assert.rejects(start, /^Error: The crypto payment could not start\./)
  assert.match(
    logs[0],
    /^error .*Invalid API key\. \(HTTP 401, AUTH_REQUIRED\)/
  )
  assert.ok(!logs[0].includes("tm_key"))

  answers["POST /pay/v1/invoice"] = [302, {}, { location: options.url }]
  await assert.rejects(start, /could not start/)
  assert.equal(requests.length, 2, "does not follow a redirect")
})

test("authorizePayment: follows the payment in Turmite", async () => {
  const status = async (...payments) => {
    withPayments(...payments)
    return (await provider().authorizePayment({ data: session })).status
  }
  assert.equal(await status(), "requires_more")
  assert.equal(await status(payment("waiting")), "requires_more")
  assert.equal(await status(payment("expired")), "requires_more")
  assert.equal(await status(payment("confirming")), "pending_authorization")
  assert.equal(await status(payment("confirmed")), "pending_authorization")
  assert.equal(await status(payment("partially_paid")), "pending_authorization")
  assert.equal(await status(payment("refunded")), "canceled")
  assert.equal(await status(payment("finished")), "captured")
  assert.equal(
    await status(payment("waiting"), payment("finished")),
    "captured"
  )
  assert.equal(requests[0].searchParams.get("invoiceId"), session.invoice_id)

  assert.equal(
    await status(payment("finished", { price_amount: 4.99 })),
    "error"
  )
  assert.equal(
    await status(payment("finished", { price_currency: "usd" })),
    "error"
  )
  assert.match(logs.at(-1), /^error .*does not agree with session payses_1/)
  await assert.rejects(
    provider().authorizePayment({ data: {} }),
    /no Turmite invoice/
  )
})

test("deletePayment and cancelPayment: refuse when the customer paid", async () => {
  for (const status of [
    "confirming",
    "confirmed",
    "partially_paid",
    "finished",
  ]) {
    withPayments(payment(status))
    const paid = { code: "payment_session_already_paid" }
    await assert.rejects(provider().deletePayment({ data: session }), paid)
    await assert.rejects(provider().cancelPayment({ data: session }), paid)
  }
  for (const payments of [
    [],
    [payment("waiting")],
    [payment("expired")],
    [payment("refunded")],
  ]) {
    withPayments(...payments)
    assert.deepEqual(await provider().deletePayment({ data: session }), {
      data: session,
    })
    assert.deepEqual(await provider().cancelPayment({ data: session }), {
      data: session,
    })
  }
  assert.deepEqual(await provider().deletePayment({ data: {} }), { data: {} })
})

test("updatePayment: makes a new invoice for a new price only", async () => {
  withPayments()
  const update = (amount) =>
    provider().updatePayment({ data: session, amount, currency_code: "eur" })
  assert.deepEqual(await update("49.90"), { data: session })
  assert.equal(requests.length, 0)
  assert.equal((await update(60)).data.price_amount, "60.00")
  withPayments(payment("confirming"))
  await assert.rejects(update(70), { code: "payment_session_already_paid" })
})

test("refundPayment: the refund of the last money needs the mark in Turmite", async () => {
  const refund = (amount, data = session) =>
    provider().refundPayment({ data, amount })
  withPayments(payment("finished"))
  await assert.rejects(refund(49.9), /Mark as refunded/)
  const { data } = await refund(10)
  assert.deepEqual(data, { ...session, refunded_amount: "10" })
  assert.match(
    logs.at(-1),
    /refund of 10\.00 eur for payment 5077125051 is recorded/
  )
  await assert.rejects(refund(39.9, data), /Mark as refunded/)
  assert.equal((await refund(39.89, data)).data.refunded_amount, "49.89")
  withPayments(payment("refunded"))
  assert.equal((await refund(39.9, data)).data.refunded_amount, "49.9")
  assert.equal((await refund(49.9)).data.refunded_amount, "49.9")
})

test("capturePayment: only when Turmite has the money", async () => {
  withPayments(payment("finished"))
  assert.equal(
    (await provider().capturePayment({ data: session })).data.payment_id,
    "5077125051"
  )
  withPayments(payment("confirming"))
  await assert.rejects(
    provider().capturePayment({ data: session }),
    /not paid in full/
  )
})

const now = () => Math.floor(Date.now() / 1000)
function webhook(body, { key = secret, time = now() } = {}) {
  const rawData = Buffer.from(
    typeof body === "string" ? body : JSON.stringify(body)
  )
  const mac = createHmac("sha256", key)
    .update(`${time}.`)
    .update(rawData)
    .digest("hex")
  const headers = {
    "x-turmite-timestamp": String(time),
    "x-turmite-signature": `v1=${mac}`,
  }
  return { data: {}, rawData, headers }
}

test("webhook: maps each status to an action of Medusa", async () => {
  const actions = {
    waiting: "pending",
    confirming: "authorized",
    confirmed: "authorized",
    partially_paid: "authorized",
    finished: "captured",
    expired: "canceled",
    refunded: "canceled",
  }
  for (const [status, action] of Object.entries(actions)) {
    const result = await provider().getWebhookActionAndData(
      webhook(payment(status))
    )
    assert.equal(result.action, action, status)
    assert.equal(result.data.session_id, "payses_1")
    assert.equal(result.data.amount.numeric, 49.9)
  }
  for (const order_id of [null, "1042"]) {
    const other = webhook(payment("finished", { order_id }))
    assert.deepEqual(await provider().getWebhookActionAndData(other), {
      action: "not_supported",
    })
  }
})

test("webhook: refuses a wrong signature", async () => {
  const refused = { type: "unauthorized", message: /IPN secret/ }
  const check = (payload) =>
    assert.rejects(provider().getWebhookActionAndData(payload), refused)
  await check(webhook(payment("finished"), { key: "other" }))
  await check({ ...webhook(payment("finished")), headers: {} })
  const { headers } = webhook(payment("waiting"))
  await check({ ...webhook(payment("finished")), headers })
})

test("webhook: reads the payment again when its signature is old", async () => {
  answers["GET /pay/v1/payment/5077125051"] = [200, payment("refunded")]
  const old = webhook(payment("finished"), { time: now() - 3600 })
  assert.equal(
    (await provider().getWebhookActionAndData(old)).action,
    "canceled"
  )
  const forged = webhook(payment("finished"), {
    time: now() - 3600,
    key: "other",
  })
  await assert.rejects(provider().getWebhookActionAndData(forged), {
    type: "unauthorized",
  })
})

test("webhook: accepts each signature that Turmite made", async () => {
  for (const { name, body, signature_v1: signature, timestamp } of vectors) {
    answers["GET /pay/v1/payment/5077125051"] = [200, payment("finished")]
    const headers = {
      "x-turmite-timestamp": String(timestamp),
      "x-turmite-signature": `v1=${"0".repeat(64)}, ${signature}`,
    }
    const payload = { data: {}, rawData: body, headers }
    const { payment_id: id } = JSON.parse(body)
    // The vectors are old, so the provider reads the payment again.
    const result = provider().getWebhookActionAndData(payload)
    if (id === 5077125051) assert.equal((await result).action, "captured", name)
    else
      await assert.rejects(
        result,
        (error) => error.type !== "unauthorized",
        name
      )
    const changed = { ...payload, rawData: `${body} ` }
    await assert.rejects(
      provider().getWebhookActionAndData(changed),
      { type: "unauthorized" },
      name
    )
  }
})
