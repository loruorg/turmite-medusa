import { defineConfig, loadEnv } from "@medusajs/framework/utils"

loadEnv(process.env.NODE_ENV || "development", process.cwd())

module.exports = defineConfig({
  projectConfig: {
    databaseUrl: process.env.DATABASE_URL,
    http: {
      storeCors: process.env.STORE_CORS!,
      adminCors: process.env.ADMIN_CORS!,
      authCors: process.env.AUTH_CORS!,
      jwtSecret: process.env.JWT_SECRET,
      cookieSecret: process.env.COOKIE_SECRET,
    },
  },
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
              webhookUrl: `http://127.0.0.1:${process.env.PORT}/hooks/payment/turmite_turmite`,
              successUrl: "http://localhost:8000/api/crypto-return",
              cancelUrl: "http://localhost:8000/checkout",
            },
          },
        ],
      },
    },
  ],
})
