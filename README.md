# medusa-payment-turmite

A payment provider for [Medusa](https://medusajs.com) v2 that takes crypto through [Turmite](https://turmite.com), a free payment gateway that you run on your own server. Customers pay in Bitcoin, Monero, ETH, USDT, USDC and other coins to addresses that belong to you.

The provider creates a Turmite invoice for the payment session. Your storefront sends the customer to the invoice page. A signed webhook then places the order and captures the payment, also when the customer closed the tab.

## Requirements

- Medusa 2.24 or later
- A [Turmite server](https://turmite.com/docs/install/), with an API key and the IPN secret of a project
- On mainnet, a public `https` address for your Medusa server

## Install

```bash
npm install medusa-payment-turmite
```

Add the provider to `medusa-config.ts`:

```ts
module.exports = defineConfig({
  // ...
  modules: [
    {
      resolve: "@medusajs/medusa/payment",
      options: {
        providers: [
          {
            resolve: "medusa-payment-turmite/providers/turmite",
            id: "turmite",
            options: {
              url: process.env.TURMITE_URL,
              apiKey: process.env.TURMITE_API_KEY,
              ipnSecret: process.env.TURMITE_IPN_SECRET,
              webhookUrl: "https://api.example.com/hooks/payment/turmite_turmite",
              successUrl: "https://shop.example.com/api/crypto-return",
              cancelUrl: "https://shop.example.com/checkout",
            },
          },
        ],
      },
    },
  ],
})
```

Start Medusa. In the Medusa Admin, open **Settings > Regions**, edit a region and add **Turmite** to its payment providers.

## Options

Medusa does not start when a required option is missing.

| Option | Required | Value |
| --- | --- | --- |
| `url` | yes | The site URL of your Turmite server, for example `https://pay.example.com`. It can have a path |
| `apiKey` | yes | A project key (`tm_...`) from **API keys** in the Turmite dashboard |
| `ipnSecret` | yes | **Settings > General > IPN secret** of the same project |
| `webhookUrl` | yes | The address of your Medusa server and `/hooks/payment/turmite_<id>`, where `<id>` is the `id` of the provider |
| `successUrl` | yes | The storefront page after the payment |
| `cancelUrl` | yes | The storefront page after the payment expired |
| `description` | no | The text that the customer sees on the Turmite page. The default is `Your order` |

## Storefront

Create the session when the customer clicks the pay button, then open `invoice_url`. This component works in the Next.js starter of Medusa:

```tsx
"use client"

import { initiatePaymentSession } from "@lib/data/cart"
import { HttpTypes } from "@medusajs/types"
import { Button } from "@modules/common/components/ui"
import { useParams } from "next/navigation"
import { useState } from "react"
import ErrorMessage from "../error-message"

const TURMITE = "pp_turmite_turmite"

export default function CryptoPaymentButton({ cart, notReady }: { cart: HttpTypes.StoreCart; notReady: boolean }) {
  const { countryCode } = useParams()
  const [error, setError] = useState<string | null>(null)

  const pay = async () => {
    const back = `${window.location.origin}/api/crypto-return?cart_id=${cart.id}&country_code=${countryCode}`
    try {
      const { payment_collection } = await initiatePaymentSession(cart, {
        provider_id: TURMITE,
        data: { success_url: back, cancel_url: back },
      })
      const session = payment_collection.payment_sessions?.find((s) => s.provider_id === TURMITE)
      window.location.assign(session?.data.invoice_url as string)
    } catch (err) {
      setError((err as Error).message)
    }
  }

  return (
    <>
      <Button disabled={notReady} onClick={pay} size="large">Pay with crypto</Button>
      <ErrorMessage error={error} />
    </>
  )
}
```

`success_url` and `cancel_url` are optional. They must be on the site of `successUrl` and `cancelUrl`.

The page that the customer comes back to completes the cart. The provider asks Turmite for the status, so the page cannot mark an order as paid. `src/app/api/crypto-return/route.ts`:

```ts
import { placeOrder } from "@lib/data/cart"
import { setCartId } from "@lib/data/cookies"
import { unstable_rethrow } from "next/navigation"
import { NextRequest, NextResponse } from "next/server"

export async function GET({ nextUrl }: NextRequest) {
  const cartId = nextUrl.searchParams.get("cart_id")
  const checkout = `${nextUrl.origin}/${nextUrl.searchParams.get("country_code")}/checkout?step=payment`
  if (!cartId) return NextResponse.redirect(checkout)

  await setCartId(cartId)
  try {
    // Redirects to the order when Turmite has seen the payment.
    await placeOrder(cartId)
  } catch (error) {
    unstable_rethrow(error)
  }
  return NextResponse.redirect(checkout)
}
```

In the starter, also add `pp_turmite_turmite: { title: "Crypto", icon: <CreditCard /> }` to `paymentInfoMap` in `src/lib/constants.tsx`, and a case for `pp_turmite_turmite` with the button above to `payment-button/index.tsx`.

## Order status

| Turmite | Medusa |
| --- | --- |
| `waiting` | No order. The cart stays open |
| `confirming`, `confirmed` | Medusa places the order. Its payment is **Awaiting** |
| `partially_paid` | The same. The customer can send the rest |
| `finished` | The payment is **Captured**. Ship the order |
| `expired` | No change. A late deposit still captures the payment. Cancel an order that stays **Awaiting** by hand |
| `refunded` | No change until you refund the payment in Medusa |

When a customer already sent money, Medusa cannot replace the payment session, so they cannot pay a second time with another method.

## Refunds

Turmite does not send money back. For a full refund:

1. Send the money from your wallet or with a [payout](https://turmite.com/docs/payouts/).
2. In Turmite, open the payment and select **Mark as refunded**.
3. Refund the payment in the Medusa Admin.

Medusa refuses a full refund before step 2. For a part of the amount, send the money and record the refund in Medusa.

To cancel a paid order, do steps 1 and 2 first. Medusa then records the refund when it cancels the order. If you cancel first, the payment stays **Captured**, and Medusa cannot record the refund later.

## Webhooks

The provider checks the signature of each webhook. Medusa answers `200` before that check and handles the webhook 5 seconds later, so look in the log of Medusa for refused webhooks. In production, use the [Redis Event Module](https://docs.medusajs.com/resources/infrastructure-modules/event/redis). It tries a webhook again after a failure.

## Test

Run Turmite in [demo mode](https://turmite.com/docs/quick-start/), where the chains are simulated, and set `url` to its address. Buy a product, select a coin on the invoice page, and pay with **Simulate a deposit** on the payment in the Turmite dashboard.

## Help

The [Medusa guide on turmite.com](https://turmite.com/docs/medusa/) has a list of problems. Open an [issue](https://github.com/turmitehq/turmite-medusa/issues) or write to contact@turmite.com. The source of Turmite is at https://github.com/turmitehq/turmite.

[MIT license](LICENSE)
