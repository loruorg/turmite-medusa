# medusa-payment-turmite

A Medusa v2 payment module provider for Turmite, a self-hosted crypto payment gateway, in the plugin format of
https://docs.medusajs.com/learn/fundamentals/plugins/create. The npm keywords put it on the integrations page of Medusa.

- `src/providers/turmite/service.ts`: the provider. `payment-status.ts` maps the statuses, `options.ts` checks the options.
- The session in Medusa keeps the invoice. Each decision reads the payment from Turmite, never from the storefront.
- Medusa merges the data that the storefront sent into the session. Read only fields that `InvoiceData` names.
- `src/admin/` is empty: `medusa plugin:build` needs the folder. The Medusa CLI needs `ajv` 8, and `npm ci` leaves it out when
  `package.json` does not name it.
- API and webhooks: https://turmite.com/docs/api-reference/ and https://turmite.com/docs/webhooks/.
- `test/fixtures/signatures.json` is a copy of the vectors that Turmite tests its own signatures with.

## Test

```sh
npm ci
npm run format:check && npm run lint && npm run typecheck && npm run build && npm test
```

`npm test` tests the build. The end-to-end test installs the package in a new Medusa app with PostgreSQL and pays on a real
Turmite server in demo mode. It needs Docker on Linux and the variables that `test/e2e.mjs` names. Run it for the
oldest and the newest Medusa that the README names:

```sh
sh test/run.sh 2.25.7 18140
```

## Release

Raise `version` in `package.json` and `package-lock.json` (`npm version --no-git-tag-version 1.0.1`), commit and push to
`main`. `.github/workflows/publish.yml` publishes a version that is not on npm yet, with provenance.
