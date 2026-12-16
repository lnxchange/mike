// Where the image provides a jail, LibreOffice is started through chroot as
// the parser user and sees only paths inside it. A real chroot needs root, so
// the launch is observed here and exercised for real in the backend image.
import { EventEmitter } from "node:events";
import fs from "node:fs";
import { chmod, mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, relative } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const launches: { command: string; args: string[]; options: Record<string, unknown> }[] = [];
const removals: { args: string[]; options: Record<string, unknown> }[] = [];
let exitCodes: number[] = [];
let chrootPermitted = true;
let mknodPermitted = true;
const mknods: string[][] = [];

vi.mock("node:child_process", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:child_process")>();
  return {
    ...actual,
    execFile: vi.fn((command: string, args: string[], _options: object, done: (error: Error | null) => void) => {
      if (command === "mknod") {
        mknods.push(args);
        done(mknodPermitted ? null : new Error("mknod: Operation not permitted"));
        return;
      }
      done(chrootPermitted ? null : new Error("chroot: cannot change root directory"));
    }),
    spawn: vi.fn((command: string, args: string[], options: Record<string, unknown>) => {
      const child = Object.assign(new EventEmitter(), { stderr: new EventEmitter(), kill: vi.fn(), unref: vi.fn() });
      if (command === "rm" || (args[0] === "sweep" || args[0] === "remove")) {
        removals.push({ args, options });
        if (command === "rm") fs.rmSync(args.at(-1)!, { recursive: true, force: true });
        queueMicrotask(() => child.emit("close", 0));
        return child;
      }
      launches.push({ command, args, options });
      const code = exitCodes.shift() ?? 0;
      queueMicrotask(() => {
        if (code === 0) {
          const chroot = command === "chroot" ? 0 : args.indexOf("chroot") + 1;
          const jailed = command === "chroot" || chroot > 0;
          const outdir = args[args.indexOf("--outdir") + 1];
          fs.writeFileSync(join(jailed ? args[chroot + 1] : "", outdir, "source.pdf"), "converted");
        }
        child.emit("close", code);
      });
      return child;
    }),
  };
});
vi.mock("node:fs/promises", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:fs/promises")>();
  return { ...actual, chown: vi.fn(async () => {}) };
});

let jail: string;

beforeEach(async () => {
  launches.length = 0;
  removals.length = 0;
  exitCodes = [];
  chrootPermitted = true;
  mknodPermitted = true;
  mknods.length = 0;
  jail = await mkdtemp(join(tmpdir(), "mike-jail-"));
  await mkdir(join(jail, "usr/lib/libreoffice/program"), { recursive: true });
  await mkdir(join(jail, "tmp"));
  await mkdir(join(jail, "var/tmp"), { recursive: true });
  await writeFile(join(jail, "usr/lib/libreoffice/program/soffice.bin"), "");
  await chmod(join(jail, "usr/lib/libreoffice/program/soffice.bin"), 0o755);
  await writeFile(join(jail, "soffice"), "");
  await chmod(join(jail, "soffice"), 0o755);
  vi.stubEnv("SOFFICE_BINARY_PATH", join(jail, "soffice"));
  vi.stubEnv("SOFFICE_JAIL_DIR", jail);
  vi.stubEnv("EXTRACTION_USER_ID", "10001");
  vi.spyOn(process, "getuid").mockReturnValue(0);
  vi.spyOn(process, "platform", "get").mockReturnValue("linux");
  vi.spyOn(console, "warn").mockImplementation(() => {});
  const actualStat = fs.promises.stat.bind(fs.promises);
  vi.spyOn(fs.promises, "stat").mockImplementation(async (target) => {
    const name = String(target);
    if (name.endsWith("/dev/null") || name.endsWith("/dev/urandom")) {
      if (!mknods.some((args) => args.includes(name))) {
        throw Object.assign(new Error("ENOENT"), { code: "ENOENT" });
      }
      return { isCharacterDevice: () => true } as fs.Stats;
    }
    return actualStat(target);
  });
  vi.resetModules();
});

afterEach(async () => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  await rm(jail, { recursive: true, force: true });
});

const RTF = Buffer.from("{\\rtf1 text}");

describe.skipIf(process.platform === "win32")("LibreOffice in its jail", () => {
  it("starts through chroot as the parser user, with paths as the jail sees them", async () => {
    const { docxToPdf } = await import("../convert.js");
    expect((await docxToPdf(RTF)).toString()).toBe("converted");

    expect(launches).toHaveLength(1);
    const [{ command, args, options }] = launches;
    expect(command).toBe("chroot");
    expect(args.slice(0, 3)).toEqual(["--userspec=10001:10001", jail, "/usr/lib/libreoffice/program/soffice.bin"]);
    // Nothing LibreOffice is told names a path outside the jail.
    expect(args.slice(3).join(" ")).not.toContain(jail);
    expect(args[args.indexOf("--outdir") + 1]).toMatch(/^\/var\/tmp\/mike-soffice-[^/]+\/work$/);
    expect(args.at(-1)).toMatch(/^\/var\/tmp\/mike-soffice-[^/]+\/work\/source$/);
    expect(args.find((arg) => arg.startsWith("-env:UserInstallation="))).toMatch(/^-env:UserInstallation=file:\/\/\/var\/tmp\/mike-soffice-[^/]+\/profile$/);
    const env = options.env as Record<string, string>;
    expect(env.HOME).toMatch(/^\/var\/tmp\/mike-soffice-/);
    expect(env.LD_LIBRARY_PATH).toBe("/usr/lib/libreoffice/program");
    // chroot changes user itself; root must still be root to call it.
    expect(options).not.toHaveProperty("uid");
    expect(fs.readdirSync(join(jail, "tmp"))).toEqual([]);
  });

  it("starts LibreOffice again when it asks to be restarted after writing its profile", async () => {
    exitCodes = [81, 0];
    const { docxToPdf } = await import("../convert.js");
    expect((await docxToPdf(RTF)).toString()).toBe("converted");
    expect(launches).toHaveLength(2);
  });

  it("gives the restart only what is left of the conversion's deadline", async () => {
    exitCodes = [81, 0];
    const timers = vi.spyOn(globalThis, "setTimeout");
    const { docxToPdf } = await import("../convert.js");
    await docxToPdf(RTF, { timeoutMs: 40_000 });
    const deadlines = timers.mock.calls.map(([, ms]) => ms).filter((ms): ms is number => typeof ms === "number" && ms > 30_000);
    expect(deadlines).toHaveLength(2);
    expect(deadlines[0]).toBeLessThanOrEqual(40_000);
    expect(deadlines[1]).toBeLessThanOrEqual(deadlines[0]);
  });

  it("starts LibreOffice under a memory limit when the caller sets one", async () => {
    const { docxToPdf } = await import("../convert.js");
    await docxToPdf(RTF, { memoryMb: 512 });
    const [{ command, args, options }] = launches;
    expect(command).toBe("prlimit");
    const bytes = 512 * 1024 * 1024;
    expect(args.slice(0, 5)).toEqual([`--data=${bytes}:${bytes}`, `--as=${bytes + 1024 ** 3}:${bytes + 1024 ** 3}`, "--core=0:0", "--", "chroot"]);
    expect(args.slice(5, 8)).toEqual(["--userspec=10001:10001", jail, "/usr/lib/libreoffice/program/soffice.bin"]);
    expect((options.env as Record<string, string>).MALLOC_ARENA_MAX).toBe("2");
  });

  it("reads a relative SOFFICE_JAIL_DIR from the backend's directory, once", async () => {
    // chroot is started from "/", where a relative path would name another place.
    vi.stubEnv("SOFFICE_JAIL_DIR", relative(process.cwd(), jail));
    const { docxToPdf, sofficeJail } = await import("../convert.js");
    expect(await sofficeJail()).toBe(jail);
    await docxToPdf(RTF);
    expect(launches[0].args[1]).toBe(jail);
  });

  it("removes sockets that killed conversions left in the jail's /tmp, once they are old", async () => {
    const abandoned = join(jail, "tmp", "OSL_PIPE_SingleOfficeIPC_old");
    const live = join(jail, "tmp", "OSL_PIPE_SingleOfficeIPC_live");
    await writeFile(abandoned, "");
    await writeFile(live, "");
    const hourAgo = new Date(Date.now() - 60 * 60_000);
    fs.utimesSync(abandoned, hourAgo, hourAgo);
    const { docxToPdf } = await import("../convert.js");
    await docxToPdf(RTF);
    // Another conversion's socket may still be in use.
    expect(fs.readdirSync(join(jail, "tmp"))).toEqual(["OSL_PIPE_SingleOfficeIPC_live"]);
  });

  it("refuses to convert, and says why, where chroot is not permitted", async () => {
    chrootPermitted = false;
    const { docxToPdf, sofficeJail } = await import("../convert.js");
    await expect(sofficeJail()).rejects.toMatchObject({ kind: "conversion.unavailable", code: "conversion_unavailable" });
    await expect(docxToPdf(RTF)).rejects.toMatchObject({ kind: "conversion.unavailable", message: expect.stringMatching(/does not let the backend use chroot/) });
    expect(launches).toEqual([]);
    expect(console.warn).toHaveBeenCalledWith(expect.stringMatching(/Office conversion is unavailable: LibreOffice does not run outside the jail/));
  });

  it("is always the helper's own jail through the backend image's helper", async () => {
    vi.spyOn(process, "getuid").mockReturnValue(10002);
    vi.stubEnv("MIKE_PARSER_HELPER", "/usr/local/libexec/mike-as-parser");
    const { sofficeJail } = await import("../convert.js");
    expect(await sofficeJail()).toBe("/opt/mike-soffice-jail");
  });

  it("is not used by a backend that is not root", async () => {
    vi.spyOn(process, "getuid").mockReturnValue(1000);
    const { sofficeJail } = await import("../convert.js");
    expect(await sofficeJail()).toBeNull();
  });
});
