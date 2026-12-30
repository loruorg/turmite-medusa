// Buys through the Store API of a running Medusa app and pays on a real Turmite server in demo mode.
// Usage: e2e.mjs MEDUSA_URL, with TURMITE_IPN_SECRET, and
//   TURMITE_PAY   a command that pays: `pay ORDER_ID [COIN] [FRACTION] [CONFIRMATIONS]`,
//                 and changes a payment by hand: `action ORDER_ID mark-paid|refunded`
//   DATABASE      a command that runs its last argument as SQL in the database of the app

import assert from "node:assert/strict"
import { execFile } from "node:child_process"
import { createHmac, randomBytes } from "node:crypto"
import { setTimeout as sleep } from "node:timers/promises"
import { promisify } from "node:util"

const { TURMITE_IPN_SECRET, TURMITE_PAY, DATABASE } = process.env
const url = process.argv[2]
const run = randomBytes(3).toString("hex")
const PROVIDER = "pp_turmite_turmite"
const exec = promisify(execFile)
const turmite = async (...args) =>
  JSON.parse((await exec(TURMITE_PAY, args)).stdout)

async function call(method, path, body, headers = {}) {
  const response = await fetch(`${url}${path}`, {
    method,
    headers: { "content-type": "application/json", ...headers },
    body: body && JSON.stringify(body),
  })
  const text = await response.text()
  const answer = text.startsWith("{") ? JSON.parse(text) : text
  return { status: response.status, body: answer }
}
async function ok(...args) {
  const { status, body } = await call(...args)
  assert.ok(
    status < 300,
    `${args[0]} ${args[1]}: ${status} ${JSON.stringify(body)}`
  )
  return body
}

const login = { email: "admin@example.com", password: "Password1234" }
const { token } = await ok("POST", "/auth/user/emailpass", login)
const asAdmin = { authorization: `Bearer ${token}` }
const [command, ...args] = DATABASE.split(" ")
const sql = async (query) =>
  (await exec(command, [...args, query])).stdout.trim()
const key = await sql(
  "select token from api_key where type = 'publishable' limit 1"
)
const asStore = { "x-publishable-api-key": key }
const store = (method, path, body) => ok(method, `/store${path}`, body, asStore)
const admin = (method, path, body) => ok(method, `/admin${path}`, body, asAdmin)

const { regions } = await admin("GET", "/regions?fields=id,*countries")
const region = regions.find(({ countries }) => countries.length > 0)
const country = region.countries[0].iso_2
await admin("POST", `/regions/${region.id}`, {
  payment_providers: ["pp_system_default", PROVIDER],
})
const { products } = await store(
  "GET",
  `/products?region_id=${region.id}&limit=1`
)

/** A cart that is ready to pay, and its Turmite session. */
async function checkout(name) {
  const email = `${name}-${run}@example.com`
  const address = {
    first_name: "Test",
    last_name: "Customer",
    address_1: "Street 1",
    city: "City",
    postal_code: "1000",
    country_code: country,
  }
  const { cart } = await store("POST", "/carts", {
    region_id: region.id,
    email,
    shipping_address: address,
    billing_address: address,
    items: [{ variant_id: products[0].variants[0].id, quantity: 1 }],
  })
  const { shipping_options: options } = await store(
    "GET",
    `/shipping-options?cart_id=${cart.id}`
  )
  await store("POST", `/carts/${cart.id}/shipping-methods`, {
    option_id: options[0].id,
  })
  const { payment_collection: collection } = await store(
    "POST",
    "/payment-collections",
    {
      cart_id: cart.id,
    }
  )
  const buyer = { email, cartId: cart.id, collectionId: collection.id }
  return { ...buyer, session: await select(buyer) }
}
async function select({ collectionId }, provider = PROVIDER) {
  const path = `/payment-collections/${collectionId}/payment-sessions`
  const body = {
    provider_id: provider,
    data: { invoice_id: "1", price_amount: "0.01" },
  }
  const { payment_collection: collection } = await store("POST", path, body)
  return collection.payment_sessions.find(
    (session) => session.provider_id === provider
  )
}
const complete = ({ cartId }) => store("POST", `/carts/${cartId}/complete`)
async function orders({ email }) {
  const fields =
    "id,email,total,payment_status,*payment_collections.payments,*payment_collections.payments.captures"
  const found = await admin(
    "GET",
    `/orders?q=${encodeURIComponent(email)}&fields=${fields}`
  )
  return found.orders
}
async function orderWith(buyer, paymentStatus) {
  let found
  for (let i = 0; i < 120; i++) {
    found = await orders(buyer)
    if (found[0]?.payment_status === paymentStatus) {
      assert.equal(found.length, 1)
      return found[0]
    }
    await sleep(500)
  }
  return assert.fail(
    `${buyer.email}: no order with ${paymentStatus}: ${JSON.stringify(found)}`
  )
}
const paymentsOf = (order) =>
  order.payment_collections.flatMap(({ payments }) => payments)

async function testPaid() {
  const buyer = await checkout("paid")
  const { data } = buyer.session
  assert.match(data.invoice_url, /\/i\//)
  assert.notEqual(data.invoice_id, "1")
  assert.equal(buyer.session.status, "pending")

  // The customer comes back without a payment.
  const early = await call(
    "POST",
    `/store/carts/${buyer.cartId}/complete`,
    undefined,
    asStore
  )
  assert.equal(early.status, 400)
  assert.equal(early.body.type, "not_allowed")
  assert.deepEqual(await orders(buyer), [])

  // The customer pays and closes the tab.
  const paid = await turmite("pay", buyer.session.id)
  const order = await orderWith(buyer, "captured")
  const [payment, ...others] = paymentsOf(order)
  assert.equal(others.length, 0)
  assert.equal(payment.amount, order.total)
  assert.equal(payment.captures.length, 1)
  assert.equal(payment.data.payment_id, String(paid.payment_id))
  assert.equal((await complete(buyer)).order.id, order.id)

  // The same webhook again, two times at the same moment.
  const again = await Promise.all([webhook(paid), webhook(paid)])
  assert.deepEqual(again, [200, 200])
  await sleep(8000)
  const same = await orderWith(buyer, "captured")
  assert.equal(paymentsOf(same)[0].captures.length, 1)
  await refund(buyer, order, payment)
  console.log("ok: paid, repeated webhooks, refund")
}

async function refund(buyer, order, payment) {
  const send = (amount) =>
    call("POST", `/admin/payments/${payment.id}/refund`, { amount }, asAdmin)
  const refused = await send(order.total)
  assert.equal(refused.status, 400)
  assert.match(refused.body.message, /Mark as refunded/)
  await orderWith(buyer, "captured")
  assert.equal((await send(1)).status, 200)
  await orderWith(buyer, "partially_refunded")
  // Medusa cancels the order, but does not record a refund that nobody sent.
  assert.deepEqual(await cancel(order), [1])
}

/** Cancels an order, and returns the refunds that Medusa has for it then. */
async function cancel({ id }) {
  await admin("POST", `/orders/${id}/cancel`, {})
  const fields = "status,*payment_collections.payments.refunds"
  const { order } = await admin("GET", `/orders/${id}?fields=${fields}`)
  assert.equal(order.status, "canceled")
  return paymentsOf(order).flatMap(({ refunds }) =>
    refunds.map(({ amount }) => amount)
  )
}

async function testCanceled() {
  const buyer = await checkout("canceled")
  await turmite("pay", buyer.session.id)
  const order = await orderWith(buyer, "captured")
  await turmite("action", buyer.session.id, "refunded")
  assert.deepEqual(await cancel(order), [order.total])
  console.log("ok: refunded in Turmite, then canceled")
}

async function testRefunded() {
  const buyer = await checkout("refunded")
  await turmite("pay", buyer.session.id)
  const order = await orderWith(buyer, "captured")
  await turmite("action", buyer.session.id, "refunded")
  const [payment] = paymentsOf(order)
  await admin("POST", `/payments/${payment.id}/refund`, { amount: order.total })
  await orderWith(buyer, "refunded")
  console.log("ok: refunded")
}

async function testPartlyPaid() {
  const buyer = await checkout("half")
  await turmite("pay", buyer.session.id, "btc", "0.5")
  const order = await orderWith(buyer, "awaiting")
  assert.equal(paymentsOf(order).length, 0)
  await turmite("pay", buyer.session.id, "btc", "0.5")
  assert.equal((await orderWith(buyer, "captured")).id, order.id)
  console.log("ok: half paid, then the rest")
}

async function testUnconfirmed() {
  const buyer = await checkout("unconfirmed")
  await turmite("pay", buyer.session.id, "btc", "1", "0")
  // The customer comes back while the deposit waits for confirmations.
  const { type, order } = await complete(buyer)
  assert.equal(type, "order")
  await orderWith(buyer, "awaiting")
  await turmite("action", buyer.session.id, "mark-paid")
  assert.equal((await orderWith(buyer, "captured")).id, order.id)
  console.log("ok: order before the confirmations")
}

function webhook(payment, secret = TURMITE_IPN_SECRET) {
  const body = JSON.stringify(payment)
  const time = String(Math.floor(Date.now() / 1000))
  const mac = createHmac("sha256", secret)
    .update(`${time}.${body}`)
    .digest("hex")
  return fetch(`${url}/hooks/payment/turmite_turmite`, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      "x-turmite-timestamp": time,
      "x-turmite-signature": `v1=${mac}`,
    },
    body,
  }).then(({ status }) => status)
}

async function testForged() {
  const buyer = await checkout("forged")
  const forged = (more) => ({
    payment_id: 1,
    payment_status: "finished",
    order_id: buyer.session.id,
    price_amount: buyer.session.amount,
    price_currency: buyer.session.currency_code,
    ...more,
  })
  await webhook(forged(), "wrong secret")
  // Correct signatures, but Turmite has no such payment for the invoice.
  await webhook(forged())
  await webhook(forged({ price_amount: 0.01 }))
  await sleep(10_000)
  assert.deepEqual(await orders(buyer), [])
  console.log("ok: wrong signature, wrong amount")
}

async function testSecondMethod() {
  const buyer = await checkout("second")
  // Without a payment, the customer can select another method and come back.
  await select(buyer, "pp_system_default")
  const session = await select(buyer)
  await turmite("pay", session.id, "btc", "1", "0")
  const path = `/store/payment-collections/${buyer.collectionId}/payment-sessions`
  const other = await call(
    "POST",
    path,
    { provider_id: "pp_system_default" },
    asStore
  )
  assert.equal(other.status, 400, JSON.stringify(other.body))
  assert.equal((await complete(buyer)).type, "order")
  console.log("ok: no second method after a payment")
}

const tests = [
  testPaid,
  testRefunded,
  testCanceled,
  testPartlyPaid,
  testUnconfirmed,
  testForged,
  testSecondMethod,
]
const results = await Promise.allSettled(tests.map((test) => test()))
const failures = results.filter(({ status }) => status === "rejected")
for (const { reason } of failures) console.error("FAIL", reason)
console.log(`${tests.length - failures.length} of ${tests.length} passed`)
process.exit(failures.length > 0 ? 1 : 0)
