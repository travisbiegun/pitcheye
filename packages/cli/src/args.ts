/**
 * Argument parsing.
 *
 * Hand-rolled rather than a CLI framework: the whole surface is six flags, and
 * a dependency here would be loaded on every CI run for no benefit. Unknown
 * flags are a hard error (exit 2) — silently ignoring `--packs clerk` (typo for
 * `--pack`) would make a gate pass that never ran the packs anyone asked for.
 */
import { PACKS } from '@pitcheye/core';

export type OutputFormat = 'text' | 'json' | 'sarif';

/**
 * The pack list is READ FROM THE ENGINE, never typed.
 *
 * A hardcoded copy here made `--pack expo` a usage error the moment Pack 7
 * shipped — the gate would have refused to run the pack it had just gained.
 */
export const KNOWN_PACKS: readonly string[] = PACKS;

export type Args = {
  path: string;
  format: OutputFormat;
  packs?: string[];
  ci: boolean;
  changedOnly: boolean;
  help: boolean;
  version: boolean;
  listRules: boolean;
  quiet: boolean;
  ignore: string[];
};

export class ArgError extends Error {}

const HELP = `pitcheye-check — deterministic cross-stack guardrails

USAGE
  pitcheye-check [path] [options]

OPTIONS
  --json                machine-readable findings (the agent contract)
  --sarif               SARIF v2.1.0 for GitHub code scanning
  --pack <a,b>          only run these packs (${KNOWN_PACKS.join(', ')})
  --changed-only        analyse only files changed vs HEAD (git diff)
  --ci                  CI mode: no colour, no source excerpts
  --ignore <glob>       skip a repo-relative path (repeatable)
  --list-rules          print the rule catalogue and exit
  --quiet               summary line only
  -h, --help            this text
  -v, --version         print the version

EXIT CODES
  0  no \`error\` findings
  1  at least one \`error\` finding
  2  usage error

EXAMPLES
  pitcheye-check . --pack clerk,db
  pitcheye-check . --json --changed-only
  pitcheye-check . --sarif > pitcheye.sarif
`;

export function parseArgs(argv: string[]): Args {
  const args: Args = {
    path: process.cwd(),
    format: 'text',
    ci: false,
    changedOnly: false,
    help: false,
    version: false,
    listRules: false,
    quiet: false,
    ignore: [],
  };
  let sawPath = false;

  for (let i = 0; i < argv.length; i++) {
    const raw = argv[i] ?? '';
    const [flag, inlineValue] = splitInline(raw);

    switch (flag) {
      case '-h':
      case '--help':
        args.help = true;
        break;
      case '-v':
      case '--version':
        args.version = true;
        break;
      case '--json':
        args.format = 'json';
        break;
      case '--sarif':
        args.format = 'sarif';
        break;
      case '--ci':
        args.ci = true;
        break;
      case '--changed-only':
        args.changedOnly = true;
        break;
      case '--list-rules':
        args.listRules = true;
        break;
      case '--quiet':
        args.quiet = true;
        break;
      case '--pack':
      case '--packs': {
        const value = inlineValue ?? argv[++i];
        if (!value) throw new ArgError('--pack requires a comma-separated list, e.g. --pack clerk,db');
        const packs = value
          .split(',')
          .map((p) => p.trim())
          .filter((p) => p.length > 0);
        const unknown = packs.filter((p) => !(KNOWN_PACKS as readonly string[]).includes(p));
        if (unknown.length > 0) {
          throw new ArgError(
            `unknown pack(s): ${unknown.join(', ')} — known packs are ${KNOWN_PACKS.join(', ')}`,
          );
        }
        args.packs = packs;
        break;
      }
      case '--ignore': {
        const value = inlineValue ?? argv[++i];
        if (!value) throw new ArgError('--ignore requires a repo-relative path');
        args.ignore.push(value.replace(/^\.\//, ''));
        break;
      }
      case '--':
        break;
      default:
        if (flag.startsWith('-')) throw new ArgError(`unknown option: ${flag}`);
        if (sawPath) throw new ArgError(`unexpected extra argument: ${raw}`);
        args.path = raw;
        sawPath = true;
    }
  }
  // `--json` and `--sarif` are mutually exclusive outputs; last one wins, and
  // that is intentional so a CI script can pass both and get SARIF.
  return args;
}

function splitInline(raw: string): [string, string | undefined] {
  const eq = raw.indexOf('=');
  if (!raw.startsWith('--') || eq === -1) return [raw, undefined];
  return [raw.slice(0, eq), raw.slice(eq + 1)];
}

export function helpText(): string {
  return HELP;
}
