import { ModuleProvider, Modules } from "@medusajs/framework/utils"
import { TurmitePaymentProvider } from "./service"

export default ModuleProvider(Modules.PAYMENT, {
  services: [TurmitePaymentProvider],
})

export type { TurmiteOptions } from "./options"
