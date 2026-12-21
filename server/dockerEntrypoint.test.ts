import { spawnSync } from "node:child_process";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

// Runs the real docker-entrypoint.sh against a fake `litestream`. The fake
// only records arguments; it cannot show how the real binary treats an
// existing database or a missing backup.

const SCRIPT = join(process.cwd(), "docker-entrypoint.sh");
const CONFIG = "/app/litestream.yml";
const EXEC_CMD = "node --env-file-if-exists=.env server/main.ts";

let dir: string;

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), "entrypoint-"));
});

afterEach(async () => {
  await rm(dir, { recursive: true, force: true });
});

async function installFake(restoreExit: number): Promise<void> {
  const fake = join(dir, "litestream");
  await writeFile(
    fake,
    `#!/bin/sh
echo "$*" >> "${dir}/calls.log"
if [ "$1" = "restore" ]; then exit ${restoreExit}; fi
exit 0
`,
    "utf8",
  );
  spawnSync("chmod", ["+x", fake]);
}

function run(env: Record<string, string>) {
  return spawnSync("/bin/sh", [SCRIPT], {
    encoding: "utf8",
    env: { PATH: `${dir}:/usr/bin:/bin`, ...env },
  });
}

async function calls(): Promise<string[]> {
  try {
    return (await readFile(join(dir, "calls.log"), "utf8"))
      .split("\n")
      .filter(Boolean);
  } catch {
    return [];
  }
}

describe("docker-entrypoint.sh", () => {
  it("restores before replicating, with the expected arguments", async () => {
    await installFake(0);
    const result = run({ DB_PATH: "/data/ufc.db" });
    expect(result.status).toBe(0);
    expect(await calls()).toEqual([
      `restore -config ${CONFIG} -if-db-not-exists -if-replica-exists /data/ufc.db`,
      `replicate -config ${CONFIG} -exec ${EXEC_CMD}`,
    ]);
  });

  it("stops startup without replicating when restore fails", async () => {
    await installFake(3);
    const result = run({ DB_PATH: "/data/ufc.db" });
    expect(result.status).not.toBe(0);
    const log = await calls();
    expect(log).toHaveLength(1);
    expect(log[0]).toMatch(/^restore /);
  });

  it("honours LITESTREAM_CONFIG for both commands", async () => {
    await installFake(0);
    run({ DB_PATH: "/data/ufc.db", LITESTREAM_CONFIG: "/x/custom.yml" });
    const log = await calls();
    expect(log[0]).toContain("-config /x/custom.yml");
    expect(log[1]).toContain("-config /x/custom.yml");
  });

  it("fails before any litestream call when DB_PATH is missing or empty", async () => {
    await installFake(0);
    for (const env of [{}, { DB_PATH: "" }] as Record<string, string>[]) {
      const result = run(env);
      expect(result.status).not.toBe(0);
      expect(result.stderr).toContain("DB_PATH");
    }
    expect(await calls()).toEqual([]);
  });

  it("is the image ENTRYPOINT in exec form", async () => {
    const dockerfile = await readFile(join(process.cwd(), "Dockerfile"), "utf8");
    expect(dockerfile).toMatch(/^ENTRYPOINT \["\/app\/docker-entrypoint\.sh"\]$/m);
    expect(dockerfile).toMatch(/^COPY .*docker-entrypoint\.sh .*\.\/$/m);
    expect(dockerfile).toMatch(/chmod \+x \/app\/docker-entrypoint\.sh/);
  });
});
