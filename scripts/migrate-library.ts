// 旧 library.json を 50_article-json と共有する <DATA_HOME>/library.json へマージする。
//
//   npm run migrate:library -- --dry-run   # 何も書かずに件数・衝突だけ表示
//   npm run migrate:library                # バックアップを取ってからマージ（旧ファイルは残す）
//
// リハーサル: ARTICLE_JSON_DATA_HOME=<共有箱のコピー> npm run migrate:library
// （本物の共有ファイルには書かない。文献 id の変換表もコピー側の articles/ から作る）
import { formatMigrationReport, migrateLibrary } from "../src/server/migrateLibrary.js";

const USAGE = "Usage: npm run migrate:library -- [--dry-run] [--legacy <old library.json>]";
const args = process.argv.slice(2);
let dryRun = false;
let legacyFile: string | undefined;
for (let i = 0; i < args.length; i++) {
  const arg = args[i];
  if (arg === "--dry-run" || arg === "-n") dryRun = true;
  else if (arg === "--legacy") legacyFile = args[++i];
  else if (arg === "--help" || arg === "-h") {
    console.log(USAGE);
    process.exit(0);
  } else throw new Error(`Unknown option ${arg}\n${USAGE}`);
}

console.log(formatMigrationReport(migrateLibrary({ dryRun, legacyFile })));
