import { Database } from "bun:sqlite";
import {
  constants as C,
  mkdirSync,
  mkdtempSync,
  realpathSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { lstat, open, readdir, readlink, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

const log = (k: string, v: unknown) =>
  console.log(
    `${k}: ${typeof v === "string" ? v : JSON.stringify(v, (_, x) => (typeof x === "bigint" ? `${x}n` : x))}`,
  );
const tryIt = async (k: string, f: () => Promise<unknown>) => {
  try {
    log(k, await f());
  } catch (e) {
    log(k, `ERR ${(e as NodeJS.ErrnoException).code} ${(e as Error).message}`);
  }
};

log("platform", `${process.platform} ${process.arch} bun ${Bun.version}`);
log("constants", {
  O_RDONLY: C.O_RDONLY,
  O_NOFOLLOW: C.O_NOFOLLOW,
  O_DIRECTORY: C.O_DIRECTORY,
  O_NONBLOCK: C.O_NONBLOCK,
  O_SYMLINK: (C as Record<string, number>).O_SYMLINK,
  UV_FS_O_FILEMAP: (C as Record<string, number>).UV_FS_O_FILEMAP,
});
const root = mkdtempSync(join(tmpdir(), "probe-"));
log("tmp", root);
log("realpath", realpathSync(root));
const outside = mkdtempSync(join(tmpdir(), "outside-"));
writeFileSync(join(outside, "f.md"), "outside");
mkdirSync(join(root, "d"));
writeFileSync(join(root, "d", "f.md"), "inside");
writeFileSync(join(root, "file.md"), "file");
await tryIt("symlink file", async () => symlinkSync(join(outside, "f.md"), join(root, "lfile")));
await tryIt("symlink dir", async () => symlinkSync(outside, join(root, "ldir"), "dir"));
await tryIt("junction", async () => symlinkSync(outside, join(root, "junc"), "junction"));
await tryIt("relative dir symlink", async () => symlinkSync("d", join(root, "rel"), "dir"));
for (const n of ["d", "file.md", "lfile", "ldir", "junc", "rel"]) {
  await tryIt(`lstat ${n}`, async () => {
    const s = await lstat(join(root, n), { bigint: true });
    return {
      sym: s.isSymbolicLink(),
      dir: s.isDirectory(),
      file: s.isFile(),
      dev: s.dev,
      ino: s.ino,
    };
  });
  await tryIt(`readlink ${n}`, () => readlink(join(root, n)));
  await tryIt(`open r ${n}`, async () => {
    const h = await open(join(root, n), "r");
    const s = await h.stat({ bigint: true });
    await h.close();
    return { dir: s.isDirectory(), file: s.isFile(), dev: s.dev, ino: s.ino };
  });
  await tryIt(`open NOFOLLOW ${n}`, async () => {
    const h = await open(join(root, n), C.O_RDONLY | (C.O_NOFOLLOW ?? 0));
    const s = await h.stat({ bigint: true });
    await h.close();
    return { dir: s.isDirectory(), file: s.isFile(), ino: s.ino };
  });
}
await tryIt("open ldir/f.md", async () => {
  const h = await open(join(root, "ldir", "f.md"), "r");
  const t = (await h.readFile()).toString();
  await h.close();
  return t;
});
await tryIt("open junc/f.md NOFOLLOW_ANY", async () => {
  const h = await open(join(root, "junc", "f.md"), C.O_RDONLY | 0x20000000);
  const t = (await h.readFile()).toString();
  await h.close();
  return t;
});
await tryIt("open ldir/f.md NOFOLLOW_ANY(darwin)", async () => {
  const h = await open(join(root, "ldir", "f.md"), C.O_RDONLY | 0x20000000);
  const t = (await h.readFile()).toString();
  await h.close();
  return t;
});
await tryIt("open realroot/d/f.md NOFOLLOW_ANY(darwin)", async () => {
  const h = await open(join(realpathSync(root), "d", "f.md"), C.O_RDONLY | 0x20000000);
  const t = (await h.readFile()).toString();
  await h.close();
  return t;
});
await tryIt("open tmp-root/d/f.md NOFOLLOW_ANY(darwin)", async () => {
  const h = await open(join(root, "d", "f.md"), C.O_RDONLY | 0x20000000);
  const t = (await h.readFile()).toString();
  await h.close();
  return t;
});
await tryIt("dev/fd dir traversal", async () => {
  const h = await open(join(root, "d"), "r");
  try {
    return (await readFile2(`/dev/fd/${h.fd}/f.md`)).toString();
  } finally {
    await h.close();
  }
});
async function readFile2(p: string) {
  const h = await open(p, "r");
  try {
    return await h.readFile();
  } finally {
    await h.close();
  }
}
await tryIt("stat vs fstat same ino", async () => {
  const s = await stat(join(root, "file.md"), { bigint: true });
  const h = await open(join(root, "file.md"), "r");
  const f = await h.stat({ bigint: true });
  await h.close();
  return { s: [s.dev, s.ino], f: [f.dev, f.ino] };
});
await tryIt("stat number ino", async () => {
  const s = await stat(join(root, "file.md"));
  return [s.dev, s.ino];
});
await tryIt("readdir buffer", async () =>
  (await readdir(root, { encoding: "buffer" })).map((b) => b.toString()),
);
await tryIt("readdir types", async () =>
  (await readdir(root, { withFileTypes: true })).map((e) => [
    e.name,
    e.isSymbolicLink(),
    e.isDirectory(),
  ]),
);
await tryIt("open dir handle readFile", async () => {
  const h = await open(join(root, "d"), "r");
  try {
    return (await h.readFile()).length;
  } finally {
    await h.close();
  }
});
await tryIt("sqlite vacuum into", async () => {
  const p = join(root, "a.db");
  const db = new Database(p, { create: true });
  db.run("CREATE TABLE t(x)");
  db.run("VACUUM INTO ?", [join(root, "b.db")]);
  db.close();
  return (await stat(join(root, "b.db"))).size;
});
await tryIt("chmod 600", async () => {
  const { chmod } = await import("node:fs/promises");
  await chmod(join(root, "file.md"), 0o600);
  return (await stat(join(root, "file.md"))).mode.toString(8);
});
await tryIt("CON write", async () => {
  const { writeFile } = await import("node:fs/promises");
  await writeFile(join(root, "CON.md"), "x", { flag: "wx" });
  return "ok";
});
await tryIt("case collision wx", async () => {
  const { writeFile } = await import("node:fs/promises");
  await writeFile(join(root, "Aa.md"), "x", { flag: "wx" });
  await writeFile(join(root, "aA.md"), "x", { flag: "wx" });
  return "both written";
});
