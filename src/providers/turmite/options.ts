import { MedusaError } from "@medusajs/framework/utils"

export interface TurmiteOptions {
  /** The site URL of the Turmite server. It can have a path. */
  url: string
  /** A project API key (`tm_...`). */
  apiKey: string
  /** The IPN secret of the same project. */
  ipnSecret: string
  /** The public URL of the webhook route of this provider in the Medusa server. */
  webhookUrl: string
  /** The storefront page for a customer who paid. */
  successUrl: string
  /** The storefront page for a customer who did not pay. */
  cancelUrl: string
  /** The text that the customer sees on the invoice page. */
  description?: string
}

const URLS = ["url", "webhookUrl", "successUrl", "cancelUrl"] as const
const SECRETS = ["apiKey", "ipnSecret"] as const

export function checkOptions(options: Record<string, unknown>): void {
  for (const name of SECRETS) {
    if (typeof options[name] !== "string" || !options[name].trim()) {
      throw invalid(name, "is missing")
    }
  }
  for (const name of URLS) {
    if (!isWebUrl(options[name])) {
      throw invalid(name, "must be a URL that starts with https:// or http://")
    }
  }
}

/**
 * The page that the storefront asked for, when it is on the site of the configured page. Any
 * visitor can send this value, so a page on another site is not accepted.
 */
export function returnUrl(requested: unknown, configured: string): string {
  if (!isWebUrl(requested)) return configured
  const isSameSite = new URL(requested).origin === new URL(configured).origin
  return isSameSite ? requested : configured
}

function isWebUrl(value: unknown): value is string {
  if (typeof value !== "string" || !URL.canParse(value)) return false
  return ["http:", "https:"].includes(new URL(value).protocol)
}

function invalid(name: string, problem: string): MedusaError {
  return new MedusaError(
    MedusaError.Types.INVALID_ARGUMENT,
    `Turmite: the option \`${name}\` ${problem}. Set it in medusa-config.ts.`
  )
}
