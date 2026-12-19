import tsPlugin from "@typescript-eslint/eslint-plugin";
import nextVitals from "eslint-config-next/core-web-vitals";

const eslintConfig = [
  {
    // Build output, vendored assets and the separately maintained mobile
    // workspace are not part of the Next.js source tree.
    ignores: [
      ".next/**",
      "node_modules/**",
      "out/**",
      "coverage/**",
      "public/**",
      "mobile/**",
    ],
  },
  {
    // Flat config only matches *.js/*.mjs/*.cjs by default. Without this,
    // every .jsx file (most of the app) is silently skipped, and
    // `eslint contexts` fails outright because that folder only contains .jsx.
    files: ["**/*.{js,jsx,mjs,cjs,ts,tsx}"],
  },
  ...nextVitals,
  {
    // #523 — explicit-`any` guardrail.
    //
    // `tsconfig.json` already runs with `"strict": true`, so `noImplicitAny`
    // is effectively on. What is left are *explicit* `any`s, each of which
    // silently opts a single site out of the type system.
    //
    // The rule starts at "warn" so the existing backlog does not turn CI red
    // while #514–#522 type each module out. Flip it to "error" once the
    // tracked count in `scripts/explicit-any-baseline.json` reaches zero —
    // `scripts/check-explicit-any.mjs` already fails the build on any *new*
    // explicit `any`, so the backlog cannot grow in the meantime.
    //
    // Escape hatch (scoped + justified, enforced by the guard script):
    //   // eslint-disable-next-line @typescript-eslint/no-explicit-any -- <reason>
    files: ["**/*.{ts,tsx}"],
    plugins: { "@typescript-eslint": tsPlugin },
    rules: {
      "@typescript-eslint/no-explicit-any": "warn",
    },
  },
  {
    // #508 - route code logs through `lib/logger`, which drops development
    // noise in production and documents what must never be logged.
    files: ["app/[[]locale]/**/*.{js,jsx,ts,tsx}"],
    rules: {
      "no-console": "error",
    },
  },
];

export default eslintConfig;
