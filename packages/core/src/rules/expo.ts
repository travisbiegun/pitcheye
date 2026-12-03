/**
 * Pack 7 — `expo` (8 rules, v0.2.0).
 *
 * The Expo + Next.js monorepo pack. Every rule here is a bug that survives a
 * green `tsc` and a green `next build`, because it only exists at the seam
 * between two runtimes: an env var that is inlined in one bundle and undefined
 * in the other, a config that is valid JSON but invalid for the store, a token
 * written to a storage backend that is not encrypted, a URL that only resolves
 * on the machine that wrote it.
 *
 * Two namespaces ship in this pack: `expo/*` for the mobile runtime and
 * `monorepo/*` for the shared-code seam.
 */
import ts from 'typescript';
import type { Rule, RuleMeta } from '../types.js';
import { calleeText, stringLiteralText, walk } from '../ast.js';
import { lineOfNode, rulesUrl, sourceFileOf } from './_shared.js';

const PACK = 'expo' as const;

function meta(m: Omit<RuleMeta, 'pack' | 'docsUrl'> & { docsUrl?: string }): RuleMeta {
  return { pack: PACK, docsUrl: m.docsUrl ?? rulesUrl(m.ruleId), ...m };
}

/* ---------------------------------------------------------------- #31 ----- */

/** Secret markers. `ANON_KEY` / `PUBLISHABLE_KEY` are deliberately absent. */
const SECRET_TOKEN = /(SECRET|SERVICE_ROLE|PRIVATE|PASSWORD|WEBHOOK|_SK$)/i;

const publicEnvSkew: Rule = {
  meta: meta({
    ruleId: 'monorepo/public-env-skew',
    severity: 'warn',
    title: 'Env var is inlined in one bundle and undefined in the other',
    signal: 'an `EXPO_PUBLIC_*` name holding a secret, or a `NEXT_PUBLIC_*` read from mobile code',
    whyItBreaks:
      'Expo inlines `EXPO_PUBLIC_*` into the JS bundle exactly as Next inlines `NEXT_PUBLIC_*` — so a server secret behind an `EXPO_PUBLIC_` prefix ships to every phone that installs the app. The mirror image is just as bad: `process.env.NEXT_PUBLIC_*` is undefined in an Expo bundle, so the mobile API base URL silently becomes `undefined` at runtime while the same file type-checks.',
    suggestedFix:
      'Keep secrets server-only (no public prefix, no client import). In mobile code read `EXPO_PUBLIC_*` only, and pass the same value to both apps from one shared env contract so the names cannot drift.',
    appliesTo: [String.raw`\.(ts|tsx|js|jsx|mjs|cjs)$`],
    signals: ['expo_public_', 'next_public_'],
    exampleBad: 'export const env = {\n  clerkSecret: process.env.EXPO_PUBLIC_CLERK_SECRET_KEY!,\n};',
    exampleGood: 'export const env = {\n  clerkPublishableKey: process.env.EXPO_PUBLIC_CLERK_PUBLISHABLE_KEY!,\n};',
  }),
  run(ctx) {
    if (isTestPath(ctx.path)) return [];
    if (!isMobilePath(ctx.path, ctx.text)) return [];
    const sf = sourceFileOf(ctx);

    const secretPublic: Array<{ line: number; name: string }> = [];
    const nextPublic: Array<{ line: number; name: string }> = [];

    walk(sf, (node) => {
      if (!ts.isPropertyAccessExpression(node)) return;
      if (node.expression.getText().replace(/\s/g, '') !== 'process.env') return;
      const name = node.name.text;
      if (name.startsWith('EXPO_PUBLIC_') && SECRET_TOKEN.test(name.slice('EXPO_PUBLIC_'.length))) {
        secretPublic.push({ line: lineOfNode(sf, node), name });
      } else if (name.startsWith('NEXT_PUBLIC_')) {
        nextPublic.push({ line: lineOfNode(sf, node), name });
      }
    });

    const out: Array<{ line: number; message: string }> = [];

    // One finding per defect class per file: the fix is one prefix decision.
    if (secretPublic.length > 0) {
      const first = secretPublic[0] as { line: number; name: string };
      const others = secretPublic.slice(1).map((h) => h.name);
      out.push({
        line: first.line,
        message: `\`${first.name}\`${others.length ? ` (also: ${others.join(', ')})` : ''} carries a secret behind \`EXPO_PUBLIC_\` — Expo inlines it into the shipped JS bundle.`,
      });
    }

    if (nextPublic.length > 0) {
      const first = nextPublic[0] as { line: number; name: string };
      out.push({
        line: first.line,
        message: `\`${first.name}\` is read in mobile code — \`NEXT_PUBLIC_*\` is undefined in an Expo bundle, so this value is silently empty at runtime.`,
      });
    }

    return out;
  },
};

/**
 * Test, spec and e2e files are not shipped.
 *
 * A test mock that points at `http://localhost:3000` is correct — the tool would
 * otherwise report its own test fixtures and every mocked fetch in the repo.
 */
function isTestPath(path: string): boolean {
  return /\.(test|spec)\.(ts|tsx|js|jsx)$/.test(path) || /(^|\/)(__tests__|tests?|e2e)\//.test(path);
}

/**
 * Is this file mobile/Expo code?
 *
 * Path first (an Expo app in a monorepo lives in `apps/mobile` or `apps/expo`),
 * then imports, because a shared component can live anywhere and still run on
 * the device.
 */
function isMobilePath(path: string, text: string): boolean {
  if (/(^|\/)(apps\/)?(mobile|expo)(\/|$)/i.test(path)) return true;
  return /from\s+['"](expo|expo-router|expo-[a-z-]+|react-native|@clerk\/clerk-expo)['"]/.test(text);
}

/* ---------------------------------------------------------------- #32 ----- */

const easPreflight: Rule = {
  meta: meta({
    ruleId: 'expo/eas-preflight-config',
    severity: 'error',
    title: 'EAS config would fail at build/submit time',
    signal: 'a production EAS profile pointing at a staging URL, or an app.json missing `ios.bundleIdentifier`/`android.package`',
    whyItBreaks:
      'EAS validates these on the build machine, after the queue, after the credentials check — a production profile wired to a staging API ships an App Store build that talks to the wrong backend, and a missing bundle identifier cannot be submitted at all. Both are cheap to catch locally and expensive to catch at 2am in a release.',
    suggestedFix:
      'Point every production/release profile at the production URL, and set both `expo.ios.bundleIdentifier` and `expo.android.package` in app.json (once; EAS caches them per app).',
    // `[^/]*` so a fixture (or a renamed config) like `bad-app.json` still
    // matches: gating on an exact basename is the false-negative trap that bit
    // the middleware rules in v1.0.
    appliesTo: [String.raw`(^|/)[^/]*(eas|app)\.json$`],
    signals: ['build', 'bundleidentifier', 'ios'],
    exampleBad: '{ "build": { "production": { "env": { "EXPO_PUBLIC_API_URL": "https://staging.example.vercel.app" } } } }',
    exampleGood: '{ "build": { "production": { "autoIncrement": true, "env": { "EXPO_PUBLIC_API_URL": "https://www.example.com" } } } }',
  }),
  run(ctx) {
    const parsed = parseJson(ctx.text);
    if (!parsed || typeof parsed !== 'object') return []; // let Expo report bad JSON
    const out: Array<{ line: number; message: string }> = [];

    // (a) eas.json — a production profile pointing somewhere else.
    const eas = parsed as { build?: Record<string, unknown> };
    if (eas.build && typeof eas.build === 'object') {
      for (const [profile, value] of Object.entries(eas.build)) {
        if (!isProductionProfile(profile)) continue;
        const env = (value as { env?: Record<string, unknown> } | null)?.env;
        if (!env || typeof env !== 'object') continue;
        const profileLine = lineOfKey(ctx.lines, profile) ?? 1;
        for (const [key, v] of Object.entries(env)) {
          if (typeof v !== 'string' || !isNonProductionUrl(v)) continue;
          out.push({
            // Search FROM the profile's line: the same URL is usually also in
            // the preview profile above it, and anchoring on the first
            // occurrence reported the wrong block.
            line: lineContaining(ctx.lines, v, profileLine) ?? profileLine,
            message: `Production profile \`${profile}\` sets \`${key}\` to \`${v}\` — an App Store build would talk to a non-production backend.`,
          });
        }
      }
    }

    // (b) app.json — an incomplete native identity cannot be submitted.
    //
    // ONE finding, not one per platform: it is a single defect ("no native
    // identity") and a single edit, and reporting ios + android separately
    // doubles the output for one fix.
    const app = (parsed as { expo?: Record<string, unknown> }).expo;
    if (app && typeof app === 'object') {
      const ios = app.ios as { bundleIdentifier?: unknown } | undefined;
      const android = app.android as { package?: unknown } | undefined;
      const missingIos = Boolean(ios) && typeof ios?.bundleIdentifier !== 'string';
      const missingAndroid = Boolean(android) && typeof android?.package !== 'string';
      if (missingIos || missingAndroid) {
        const missing = [
          missingIos ? '`expo.ios.bundleIdentifier`' : null,
          missingAndroid ? '`expo.android.package`' : null,
        ].filter((x): x is string => x !== null);
        const anchorKey = missingIos ? 'ios' : 'android';
        out.push({
          line: lineOfKey(ctx.lines, anchorKey) ?? 1,
          message: `app.json is missing ${missing.join(' and ')} — EAS cannot submit a build without a native identifier.`,
        });
      }
    }

    return out;
  },
};

/** Profiles whose name means "this ships to real users". */
function isProductionProfile(profile: string): boolean {
  return /production|release|store|prod$/i.test(profile);
}

/** A URL that is not production — staging, test, preview, a vercel.app host. */
function isNonProductionUrl(value: string): boolean {
  if (!/^https?:\/\//i.test(value)) return false;
  return /staging|preview|sandbox|localhost|127\.0\.0\.1|\.vercel\.app|test|dev\./i.test(value);
}

/* ---------------------------------------------------------------- #33 ----- */
const domainSchemaNames =
  /^[A-Z][A-Za-z0-9]*(Input|Payload|DTO|Dto|Request|Response|Contract|Schema)[A-Za-z0-9]*Schema$/;

const sharedContractDrift: Rule = {
  meta: meta({
    ruleId: 'monorepo/shared-contract-drift',
    severity: 'warn',
    title: 'Domain contract re-declared in the mobile app',
    signal: 'an `export const <Domain>Schema = z.object(...)` in mobile code instead of an import from the shared package',
    whyItBreaks:
      'Two copies of one DTO is a schema drift generator: the web app adds a required field, the API starts rejecting mobile payloads, and nothing fails until a user cannot submit a form on a build that shipped weeks ago. Zod objects validate happily right up to the field that differs.',
    suggestedFix:
      'Import the schema from the shared package (`@app/shared/schemas/...`) and, if mobile needs a narrower shape, derive it with `.pick()`/`.omit()` so there is still one source of truth.',
    appliesTo: [String.raw`\.(ts|tsx)$`],
    signals: ['z.object('],
    exampleBad: "export const CreateListingInputSchema = z.object({\n  title: z.string().min(3),\n});",
    exampleGood: "import { CreateListingInputSchema } from '@app/shared/schemas/listing';",
  }),
  run(ctx) {
    if (isTestPath(ctx.path)) return [];
    if (!isMobilePath(ctx.path, ctx.text)) return [];
    const sf = sourceFileOf(ctx);

    // Importing a name from the shared package means the schema is shared.
    const importedNames = new Set<string>();
    for (const stmt of sf.statements) {
      if (!ts.isImportDeclaration(stmt)) continue;
      const spec = stringLiteralText(stmt.moduleSpecifier);
      if (!spec || !/@app\/shared|@shared|packages\/shared/.test(spec)) continue;
      const bindings = stmt.importClause?.namedBindings;
      if (bindings && ts.isNamedImports(bindings)) {
        for (const el of bindings.elements) importedNames.add(el.name.text);
      }
    }

    const out: Array<{ line: number; message: string }> = [];
    walk(sf, (node) => {
      if (!ts.isVariableDeclaration(node) || !ts.isIdentifier(node.name)) return;
      const name = node.name.text;
      if (!domainSchemaNames.test(name)) return;
      if (importedNames.has(name)) return;
      const init = node.initializer;
      if (!init || !ts.isCallExpression(init)) return;
      if (!/(^|\.)object$/.test(calleeText(init))) return;
      out.push({
        line: lineOfNode(sf, node),
        message: `\`${name}\` re-declares a domain contract inside the mobile app — the shared schema is the source of truth, and two copies drift silently.`,
      });
    });
    return out;
  },
};

/* ---------------------------------------------------------------- #34 ----- */
const tokenish = /(token|secret|session|password|credential|auth|refresh|jwt|bearer|api[_-]?key)/i;

const secureStoreVsAsyncStorage: Rule = {
  meta: meta({
    ruleId: 'expo/secure-store-vs-async-storage',
    severity: 'error',
    title: 'Auth token written to unencrypted AsyncStorage',
    signal: '`AsyncStorage.setItem`/`getItem` where the call or the file is about auth tokens',
    whyItBreaks:
      'AsyncStorage is a plain SQLite/file store: on a rooted or jailbroken device — or any device with a backup extracted — the session token is readable and replayable. `expo-secure-store` puts it in the iOS Keychain / Android Keystore, which is the only place a bearer token belongs.',
    suggestedFix:
      'Use `expo-secure-store` (`SecureStore.setItemAsync` / `getItemAsync`) for tokens, and keep AsyncStorage for non-sensitive UI state.',
    appliesTo: [String.raw`\.(ts|tsx|js|jsx)$`],
    signals: ['asyncstorage'],
    exampleBad: "await AsyncStorage.setItem('clerk_session_token', accessToken);",
    exampleGood: "await SecureStore.setItemAsync('clerk_session_token', accessToken);",
  }),
  run(ctx) {
    if (isTestPath(ctx.path)) return [];
    const sf = sourceFileOf(ctx);
    const text = ctx.text;
    // The signal is the storage call; the finding needs it to touch a token,
    // either by key name or because the module handles tokens throughout.
    const fileIsAuth = tokenish.test(text);

    const out: Array<{ line: number; message: string }> = [];
    walk(sf, (node) => {
      if (!ts.isCallExpression(node)) return;
      const callee = calleeText(node);
      if (!/(^|\.)AsyncStorage\.(setItem|getItem|multiSet|mergeItem)$/.test(callee)) return;
      const key = stringLiteralText(node.arguments[0]);
      const mentionsToken = key !== null ? tokenish.test(key) : false;
      if (!mentionsToken && !fileIsAuth) return;
      out.push({
        line: lineOfNode(sf, node),
        message:
          'This auth token goes into AsyncStorage, which is unencrypted on disk — use `expo-secure-store` (Keychain / Keystore).',
      });
    });

    // One finding per file: the fix is "use SecureStore", not one edit per key.
    return out.slice(0, 1);
  },
};

/* ---------------------------------------------------------------- #35 ----- */
const clerkTokenCacheMissing: Rule = {
  meta: meta({
    ruleId: 'expo/clerk-token-cache-missing',
    severity: 'error',
    title: '<ClerkProvider> has no `tokenCache`',
    signal: 'a `<ClerkProvider>` in an Expo app without a `tokenCache` prop',
    whyItBreaks:
      'Without `tokenCache`, Clerk holds the session in memory only. Every cold start signs the user out: the app re-fetches tokens on each launch, deep links land on a signed-out screen, and in-flight requests fail with "no session" — all of it looking like a random auth bug.',
    suggestedFix:
      "Pass the Expo cache: `import { tokenCache } from '@clerk/clerk-expo/token-cache'` and `<ClerkProvider tokenCache={tokenCache} …>`.",
    appliesTo: [String.raw`\.(tsx|jsx)$`],
    signals: ['<clerkprovider'],
    exampleBad: '<ClerkProvider publishableKey={process.env.EXPO_PUBLIC_CLERK_PUBLISHABLE_KEY!}>',
    exampleGood: "import { tokenCache } from '@clerk/clerk-expo/token-cache';\n<ClerkProvider publishableKey={key} tokenCache={tokenCache}>",
  }),
  run(ctx) {
    // `tokenCache` is an Expo-only prop: the Next.js `<ClerkProvider>` has no
    // such thing, so running this rule on web code reports a fix that cannot
    // be applied.
    if (isTestPath(ctx.path)) return [];
    if (!isMobilePath(ctx.path, ctx.text)) return [];
    const sf = sourceFileOf(ctx);
    const out: Array<{ line: number; message: string }> = [];

    walk(sf, (node) => {
      if (!ts.isJsxOpeningElement(node) && !ts.isJsxSelfClosingElement(node)) return;
      const tag = node.tagName;
      const tagText = ts.isIdentifier(tag) ? tag.text : '';
      if (tagText !== 'ClerkProvider') return;
      const props = node.attributes.properties.some(
        (p) => ts.isJsxAttribute(p) && ts.isIdentifier(p.name) && p.name.text === 'tokenCache',
      );
      if (props) return;
      out.push({
        line: lineOfNode(sf, node),
        message:
          '`<ClerkProvider>` has no `tokenCache` — the session lives in memory only, so every cold start signs the user out.',
      });
    });
    return out;
  },
};

/* ---------------------------------------------------------------- #36 ----- */
const localhostHardcoded: Rule = {
  meta: meta({
    ruleId: 'expo/localhost-hardcoded-api',
    severity: 'error',
    title: 'Hardcoded localhost API base URL',
    signal: 'a `http://localhost:<port>` / `127.0.0.1` literal in mobile code',
    whyItBreaks:
      'On a physical device `localhost` is the phone itself, so every request fails — and on the iOS simulator it works, which is why this reaches a TestFlight build. Over plain HTTP it is also blocked by ATS/cleartext policy on modern iOS and Android.',
    suggestedFix:
      'Read the base URL from `EXPO_PUBLIC_API_URL` and fail loudly when it is missing, so the value comes from the EAS profile instead of the source.',
    appliesTo: [String.raw`\.(ts|tsx|js|jsx)$`],
    signals: ['localhost', '127.0.0.1'],
    exampleBad: "const res = await fetch('http://localhost:3000/api/trpc/listing.list');",
    exampleGood: "const res = await fetch(`${process.env.EXPO_PUBLIC_API_URL}/api/trpc/listing.list`);",
  }),
  run(ctx) {
    if (isTestPath(ctx.path)) return [];
    if (!isMobilePath(ctx.path, ctx.text)) return [];
    // A dev-fallback resolver is the RECOMMENDED shape: it derives the LAN host
    // from Expo's `hostUri` and falls back to localhost only in development.
    // If the module also reads a real base URL from env, localhost is one
    // branch, not the base — reporting it is how this rule loses credibility.
    if (/process\.env\.(EXPO_PUBLIC|NEXT_PUBLIC)_[A-Z0-9_]*URL/.test(ctx.text)) return [];

    const sf = sourceFileOf(ctx);
    const out: Array<{ line: number; message: string }> = [];

    walk(sf, (node) => {
      const literal = stringLiteralText(node);
      if (literal === null) return;
      if (!/^https?:\/\/(localhost|127\.0\.0\.1)(:\d+)?(\/|$)/i.test(literal)) return;
      out.push({
        line: lineOfNode(sf, node),
        message: `\`${literal}\` points at the device itself — on a real phone this request cannot resolve.`,
      });
    });

    return out.slice(0, 1);
  },
};

/* ---------------------------------------------------------------- #37 ----- */
const NEW_ARCH_INCOMPATIBLE = [
  'expo-barcode-scanner',
  'expo-face-detector',
  'expo-in-app-purchases',
  'react-native-camera',
  'react-native-admob',
];

const newArchIncompatiblePlugin: Rule = {
  meta: meta({
    ruleId: 'expo/new-arch-incompatible-plugin',
    severity: 'warn',
    title: 'Config plugin is not compatible with the New Architecture',
    signal: '`newArchEnabled: true` in app.json with a plugin from the known-incompatible list',
    whyItBreaks:
      'The New Architecture removes the legacy bridge these packages are written against. `expo prebuild` still succeeds and the JS still type-checks; the app crashes at native init, or the module silently returns nothing — and the failure only appears on a native build, never in Expo Go or a web bundle.',
    suggestedFix:
      'Replace the package with its modern equivalent (`expo-barcode-scanner` → `expo-camera`, `expo-face-detector` → `expo-face-detector`\'s ML Kit successor) or pin `newArchEnabled: false` until it is ported.',
    appliesTo: [String.raw`(^|/)[^/]*app\.json$`],
    signals: ['newarchenabled', 'plugins'],
    exampleBad: '"plugins": ["expo-router", "expo-barcode-scanner"]',
    exampleGood: '"plugins": ["expo-router", "expo-camera"]',
  }),
  run(ctx) {
    const parsed = parseJson(ctx.text);
    const app = (parsed as { expo?: Record<string, unknown> } | null)?.expo;
    if (!app || typeof app !== 'object') return [];
    if (app.newArchEnabled !== true) return [];

    const plugins = app.plugins;
    if (!Array.isArray(plugins)) return [];

    const out: Array<{ line: number; message: string }> = [];
    for (const plugin of plugins) {
      const name = typeof plugin === 'string' ? plugin : Array.isArray(plugin) ? plugin[0] : null;
      if (typeof name !== 'string') continue;
      if (!NEW_ARCH_INCOMPATIBLE.includes(name)) continue;
      out.push({
        line: lineContaining(ctx.lines, name) ?? 1,
        message: `\`${name}\` is not compatible with the New Architecture — a native build crashes even though prebuild and tsc succeed.`,
      });
    }
    return out;
  },
};

/* ---------------------------------------------------------------- #38 ----- */
const missingDeepLinkScheme: Rule = {
  meta: meta({
    ruleId: 'expo/missing-deep-link-scheme',
    severity: 'error',
    title: 'No deep link `scheme` in app.json',
    signal: 'a shippable app.json (bundle id + package present) with no `expo.scheme`',
    whyItBreaks:
      'Without a `scheme`, OAuth redirects, magic links and every `expo-router` deep link have no URL to return to: the browser completes the flow and the app never opens. Clerk/Stripe redirect URLs built on the scheme break at the last step, after the user has already authenticated.',
    suggestedFix:
      'Add `"scheme": "<your-app>"` to the `expo` block of app.json, and register the same value in your auth provider\'s allowed redirect URLs.',
    appliesTo: [String.raw`(^|/)[^/]*app\.json$`],
    signals: ['"expo"', 'scheme'],
    exampleBad: '{ "expo": { "name": "SoberKey", "slug": "soberkey" } }',
    exampleGood: '{ "expo": { "name": "SoberKey", "slug": "soberkey", "scheme": "soberkey" } }',
  }),
  run(ctx) {
    const parsed = parseJson(ctx.text);
    const app = (parsed as { expo?: Record<string, unknown> } | null)?.expo;
    if (!app || typeof app !== 'object') return [];
    if (typeof app.scheme === 'string' && app.scheme.length > 0) return [];

    // Only complain once the app is otherwise shippable. An app.json that is
    // still missing its bundle identifier has a bigger problem, and reporting
    // both buries the blocker — that gap is `expo/eas-preflight-config`'s job.
    const ios = app.ios as { bundleIdentifier?: unknown } | undefined;
    const android = app.android as { package?: unknown } | undefined;
    const shippable =
      typeof ios?.bundleIdentifier === 'string' && typeof android?.package === 'string';
    if (!shippable) return [];

    return [
      {
        line: lineOfKey(ctx.lines, 'slug') ?? 1,
        message:
          'app.json declares no `expo.scheme` — OAuth redirects and deep links have no URL to return to, so the flow ends in the browser.',
      },
    ];
  },
};

/* ------------------------------------------------------------- helpers --- */

function parseJson(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    return null;
  }
}

/** First line containing `needle`, optionally starting the search at 1-based `from`. */
function lineContaining(lines: string[], needle: string, from = 1): number | null {
  for (let i = Math.max(0, from - 1); i < lines.length; i++) {
    if ((lines[i] ?? '').includes(needle)) return i + 1;
  }
  return null;
}

/**
 * 1-based line of a top-level-ish JSON key, e.g. `slug` → the `"slug":` line.
 *
 * NO dynamic RegExp: the key comes from a project's own `eas.json`, so a profile
 * named like `(a+)+$` would be compiled into the pattern and could hang the run
 * (audit PE-PUB-003). A literal `indexOf` on `"key"` followed by an optional
 * whitespace walk cannot backtrack — the cost is O(line) with no pattern engine.
 */
function lineOfKey(lines: string[], key: string): number | null {
  const needle = `"${key}"`;
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i] ?? '';
    const at = line.indexOf(needle);
    if (at === -1) continue;
    // The key must be followed by optional whitespace and a colon, so `"slug"`
    // does not match a longer key such as `"slugExtra"`.
    let cursor = at + needle.length;
    while (cursor < line.length && (line[cursor] === ' ' || line[cursor] === '\t')) cursor += 1;
    if (line[cursor] === ':') return i + 1;
  }
  return null;
}

export const expoRules: Rule[] = [
  publicEnvSkew,
  easPreflight,
  sharedContractDrift,
  secureStoreVsAsyncStorage,
  clerkTokenCacheMissing,
  localhostHardcoded,
  newArchIncompatiblePlugin,
  missingDeepLinkScheme,
];
