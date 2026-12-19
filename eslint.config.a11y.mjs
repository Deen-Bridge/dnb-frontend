import tsParser from "@typescript-eslint/parser";
import jsxA11y from "eslint-plugin-jsx-a11y";
import nextPlugin from "@next/eslint-plugin-next";
import reactHooks from "eslint-plugin-react-hooks";

// Dedicated accessibility gate: applies eslint-plugin-jsx-a11y (the static,
// axe-aligned WCAG rules) to the whole source tree, independent of the
// next/core-web-vitals lint (which only covers route files). Run with:
//
//   npm run a11y
//
// Files owned by adjacent issues are excluded and documented in
// docs/accessibility.md: the custom Modal (#82), the reader keyboard nav
// (#86), and RTL / logical-property work (#104).
export default [
  {
    ignores: [
      "app/api/**",
      "app/manifest.js",
      "app/robots.js",
      "app/sitemap.js",
      "app/sw.js",
    ],
  },
  {
    files: ["components/**/*.{js,mjs,jsx,ts,tsx}", "app/**/*.{js,mjs,jsx,ts,tsx}"],
    // #551 - jsx-a11y only inspects elements it recognises. Tell it what the
    // shared components render, or labels, images, links and buttons built
    // with them are never checked.
    settings: {
      "jsx-a11y": {
        components: {
          Image: "img",
          Link: "a",
          Button: "button",
          Input: "input",
          Textarea: "textarea",
          Label: "label",
        },
      },
    },
    linterOptions: {
      reportUnusedDisableDirectives: "off",
    },
    languageOptions: {
      ecmaVersion: "latest",
      sourceType: "module",
      parserOptions: {
        ecmaFeatures: { jsx: true },
      },
      globals: {
        window: "readonly",
        document: "readonly",
        navigator: "readonly",
        localStorage: "readonly",
        sessionStorage: "readonly",
        fetch: "readonly",
        console: "readonly",
        process: "readonly",
        Buffer: "readonly",
        global: "readonly",
        URL: "readonly",
        Request: "readonly",
        Response: "readonly",
        Headers: "readonly",
        setTimeout: "readonly",
        clearTimeout: "readonly",
        setInterval: "readonly",
        clearInterval: "readonly",
        location: "readonly",
        history: "readonly",
        NodeJS: "readonly",
        __dirname: "readonly",
      },
    },
    plugins: { "jsx-a11y": jsxA11y, "@next/next": nextPlugin, "react-hooks": reactHooks },
    rules: {
      ...jsxA11y.configs.recommended.rules,
      // next/link takes `href`, which this rule has to be told about.
      "jsx-a11y/anchor-is-valid": [
        "error",
        { components: ["Link"], specialLink: ["href"] },
      ],
    },
  },
  {
    files: ["components/**/*.{ts,tsx}", "app/**/*.{ts,tsx}"],
    languageOptions: { parser: tsParser },
  },
];