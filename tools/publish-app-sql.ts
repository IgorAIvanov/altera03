// Публікація зібраного SQL-пакета у базу.
//
// Це збірковий інструмент, а не частина server-бібліотеки: він читає sql.json
// застосунку й ходить у _sqlpackage, тобто знає про конкретний застосунок —
// рівно те, чого рантайму знати не можна. Тому живе поряд із рештою збірки.
import { join, resolve } from "@std/path";
import postgres from "postgres";
import { buildRepoPrintTemplateRepublishSql } from "./assemble-sql-package.ts";
import { configFromEnv } from "@altera/server";
import { assertDevEnvironmentOrExit } from "./dev-guard.ts";

interface SqlManifest {
  output?: string;
  outputs?: Record<string, string>;
}

/**
 * Підключення бере з оточення напряму — рантаймової конфігурації тут немає.
 *
 * `ssl` передається так само, як у рантаймі: публікація ходить у ту саму базу,
 * і керована без TLS її просто не пустить. Дефолт (за хостом) рахує вже
 * `configFromEnv`, тому тут лишається не загубити поле.
 */
function createSqlClient() {
  const { host, port, database, username, password, ssl } = configFromEnv().database;
  return postgres({ host, port, database, username, password, ssl: ssl ?? false });
}

async function loadManifest(appDir: string): Promise<SqlManifest> {
  const manifestRaw = await Deno.readTextFile(join(appDir, "sql.json"));
  return JSON.parse(manifestRaw) as SqlManifest;
}

/**
 * Скільки публікація чекає на блокування таблиці, перш ніж відмовитися.
 *
 * Без межі `alter table` чекав би вічно — а поки він стоїть у черзі за чиїмось
 * довгим читанням, за НИМ стають усі наступні запити до таблиці: деплой схеми
 * зупиняв би застосунок, не зробивши ще нічого. З межею публікація відмовляє,
 * і завдяки одній транзакції після відмови в базі лишається стара схема цілком.
 * Межа обмежує ОЧІКУВАННЯ, а не утримання: взяте блокування тримається до коміту.
 */
export const DEFAULT_LOCK_TIMEOUT = "5s";

/** Формат значення `lock_timeout` Postgres: число з одиницею (`500ms`, `5s`, `1min`); `0` — без межі. */
const LOCK_TIMEOUT_PATTERN = /^\d+\s*(ms|s|min)?$/;

export interface PublishOptions {
  verbose?: boolean;
  /** Межа очікування блокування (`lock_timeout`), умовчання — {@link DEFAULT_LOCK_TIMEOUT}. */
  lockTimeout?: string;
}

interface SqlPart {
  label: string;
  sql: string;
}

function resolveLockTimeout(value: string | undefined): string {
  const lockTimeout = (value ?? DEFAULT_LOCK_TIMEOUT).trim();
  if (!LOCK_TIMEOUT_PATTERN.test(lockTimeout)) {
    throw new Error(`lock timeout «${lockTimeout}» не розпізнано: очікується 500ms, 5s, 1min або 0`);
  }
  return lockTimeout;
}

/**
 * Накотити частини ОДНІЄЮ транзакцією: або весь пакет, або нічого.
 *
 * Доти кожна секція (структура, міграції, функції, сіди) комітилася окремо, і
 * відмова посередині лишала базу з новою структурою під старими функціями — а
 * живий сервер працював саме з цим станом. Ціна атомарності: блокування, які
 * бере структура, тримаються до кінця всього пакета, а не лише своєї секції.
 */
async function publishParts(parts: readonly SqlPart[], options: PublishOptions = {}) {
  const verboseMode = options.verbose ?? false;
  const lockTimeout = resolveLockTimeout(options.lockTimeout);
  const sql = createSqlClient();

  try {
    await sql.begin(async (tx) => {
      await tx`set local client_min_messages = error`;
      await tx`select set_config('lock_timeout', ${lockTimeout}, true)`;
      for (const part of parts) {
        await tx.unsafe(part.sql);
        if (verboseMode) console.log(`  · ${part.label}`);
      }
    });
  } catch (error) {
    // 55P03 lock_not_available — не дочекалися блокування в межах lock_timeout.
    if ((error as { code?: string }).code === "55P03") {
      throw new Error(
        `Публікацію скасовано: таблиця зайнята довше за lock_timeout = ${lockTimeout}. ` +
          `Схема в базі лишилася попередньою цілком — повтори пізніше або збільш межу (--lock-timeout=30s).`,
        { cause: error },
      );
    }
    throw error;
  } finally {
    await sql.end();
  }
}

/** `--lock-timeout=30s` з аргументів командного рядка; без прапорця — `undefined` (умовчання). */
export function lockTimeoutFromArgs(args: readonly string[]): string | undefined {
  const flag = args.find((arg) => arg.startsWith("--lock-timeout="));
  return flag?.slice("--lock-timeout=".length);
}

export async function publishSqlText(sqlText: string, options?: PublishOptions & { successMessage?: string }) {
  await publishParts([{ label: "SQL", sql: sqlText }], options);
  if (options?.verbose && options.successMessage) {
    console.log(options.successMessage);
  }
}

/**
 * Зібрати частини пакета з диска ДО підключення: порожня чи відсутня секція
 * має відмовити, не відкривши транзакції.
 */
async function readPackageParts(appDir: string, manifest: SqlManifest): Promise<SqlPart[]> {
  const sectionOutputs = manifest.outputs ?? {};
  const files = Object.keys(sectionOutputs).length > 0
    ? [
      { key: "structure", fallback: "struc_app.sql" },
      { key: "migrations", fallback: "migration_app.sql" },
      { key: "models", fallback: "models_app.sql" },
      { key: "data", fallback: "data_app.sql" },
    ].map((section) => sectionOutputs[section.key] || section.fallback)
    : [manifest.output || "app.sql"];

  const parts: SqlPart[] = [];
  for (const fileName of files) {
    const filePath = join(appDir, "_sqlpackage", fileName);
    const sqlText = await Deno.readTextFile(filePath);
    if (sqlText.trim() === "") {
      throw new Error(`Bundled SQL section is empty: ${filePath}`);
    }
    parts.push({ label: filePath, sql: sqlText });
  }

  const printTemplateRepublishSql = await buildRepoPrintTemplateRepublishSql(appDir);
  if (printTemplateRepublishSql.trim()) {
    parts.push({ label: "print templates marked with republishOnPublish", sql: printTemplateRepublishSql });
  }
  return parts;
}

export async function publishAppSql(options: { appDir: string } & PublishOptions) {
  const { appDir } = options;
  const manifest = await loadManifest(appDir);
  const parts = await readPackageParts(appDir, manifest);

  if (options.verbose) console.log("Publishing SQL package in one transaction:");
  await publishParts(parts, options);
  if (options.verbose) console.log("Committed.");

  // Після коміту й окремим з'єднанням: це звіт, а не частина схеми.
  await reportDocumentLinkProblems();
}

type DocumentLinkProblem = {
  kind: "no_index" | "uncovered_fk";
  table_name: string;
  column_name: string;
  model: string | null;
  field: string | null;
};

/**
 * Проба ребер дерева пов'язаних документів — після публікації, на тій базі,
 * куди щойно накотили схему (`app.document_link_check()`, `@core/document_core`).
 *
 * Попередження, а не відмова: публікацію кличе й розгортання, і валити його
 * через індекс, якого бракує, означало б зупинити виправлення заради
 * продуктивності. Але й не мовчання: обидві знахідки на демо-наборі не видно
 * нічим — ні помилкою, ні повільністю, — вони проявляються через рік роботи
 * або неповним деревом, яке ніхто не перевіряє.
 *
 * Застосунок без `@core/document_core` функції не має — тоді й перевіряти
 * нічого.
 */
async function reportDocumentLinkProblems() {
  const sql = createSqlClient();
  let problems: DocumentLinkProblem[];
  try {
    problems = await sql<DocumentLinkProblem[]>`select * from app.document_link_check()`;
  } catch (error) {
    // 42883 — функції немає, 42P01 — представлення немає: ядро без документів.
    const code = (error as { code?: string }).code;
    if (code === "42883" || code === "42P01") return;
    throw error;
  } finally {
    await sql.end();
  }

  const unindexed = problems.filter((p) => p.kind === "no_index");
  const uncovered = problems.filter((p) => p.kind === "uncovered_fk");

  if (unindexed.length) {
    console.warn(
      `⚠ Пов'язані документи: ${unindexed.length} колонок ребер без індексу — ` +
        `обхід дерева перегляне ці таблиці цілком:`,
    );
    for (const p of unindexed) {
      console.warn(`    ${p.table_name} (${p.column_name}) — ${p.model}.${p.field}`);
    }
    console.warn(`  Індекс, що починається з колонки, — у db/struc.sql моделі.`);
  }

  if (uncovered.length) {
    console.warn(
      `⚠ Пов'язані документи: ${uncovered.length} FK документа на документ не стали ребром дерева:`,
    );
    for (const p of uncovered) console.warn(`    ${p.table_name} (${p.column_name})`);
    console.warn(
      `  Оголоси поле в схемі через "x-ref" (або "x-ref": { …, "related": false }, якщо це не зв'язок).`,
    );
  }
}

async function main() {
  // Той самий запобіжник, що й у publish-sql: пряма точка входу не має бути
  // дірою повз нього.
  assertDevEnvironmentOrExit("publish-app-sql");

  const verboseMode = Deno.args.includes("--verbose");
  const appArg = Deno.args.find((arg) => !arg.startsWith("--"));
  if (!appArg) {
    throw new Error("Вкажи каталог застосунку: publish-app-sql <appDir> [--verbose] [--lock-timeout=5s]");
  }
  await publishAppSql({ appDir: resolve(appArg), verbose: verboseMode, lockTimeout: lockTimeoutFromArgs(Deno.args) });
}

if (import.meta.main) {
  main().catch(async (error) => {
    console.error("❌ SQL publication failed:", error);
    Deno.exit(1);
  });
}