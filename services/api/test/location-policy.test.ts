// hygiene:allow-abs-path-inputs — every path here is a synthetic policy INPUT
// (the classifier's channel, the caller-injected bases and overrides), never
// loaded from disk: the policy is pure, so a test never touches a real profile
// directory. win32 and posix path ops are selected per row so the OS axis runs
// on any host.
import { describe, expect, it } from "bun:test";
import { win32 } from "node:path";
import { resolveLocationPolicy } from "../src/server/data-directory/location-policy.js";
import type {
	LocationPolicyInput,
	LocationPolicyResult,
	ManagedLocationPolicy,
} from "../src/server/data-directory/location-policy.js";

/** Narrow the union for field reads — a row that expected a managed policy
 *  and got an unmanaged one fails HERE, naming the reason code. */
function expectManaged(result: LocationPolicyResult): ManagedLocationPolicy {
	if (result.managed !== true) {
		throw new Error(`expected a managed policy, got reason '${result.switchingUnavailableReason}'`);
	}
	return result;
}

const winBase: LocationPolicyInput = {
	platform: "win32",
	installKind: "standalone",
	workingDir: "C:\\Users\\ada\\Desktop",
	rootDir: "C:\\vt-root",
	programDir: "E:\\VibeTavern",
	osDefaultDataDir: "C:\\Users\\ada\\AppData\\Local\\VibeTavern",
};

const linuxBase: LocationPolicyInput = {
	platform: "linux",
	installKind: "standalone",
	workingDir: "/home/ada",
	rootDir: "/vt-root",
	programDir: "/opt/vibe-tavern",
	osDefaultDataDir: "/home/ada/.local/share/vibe-tavern",
};

describe("channel defaults (OS × channel)", () => {
	it("Windows ZIP (standalone): data beside the executable, settings file beside the executable", () => {
		const result = resolveLocationPolicy(winBase);
		expect(result).toEqual({
			managed: true,
			decision: "channel-default",
			dataDir: "E:\\VibeTavern\\data",
			dbPath: "E:\\VibeTavern\\data\\vibe-tavern.db",
			channelDefaultDataDir: "E:\\VibeTavern\\data",
			settingsFile: "E:\\VibeTavern\\.vibe-tavern-location.json",
			webBundleAnchor: "E:\\VibeTavern",
		});
	});

	it("Linux standalone is the same ZIP channel: ./data against the executable", () => {
		const result = resolveLocationPolicy(linuxBase);
		expect(result).toEqual({
			managed: true,
			decision: "channel-default",
			dataDir: "/opt/vibe-tavern/data",
			dbPath: "/opt/vibe-tavern/data/vibe-tavern.db",
			channelDefaultDataDir: "/opt/vibe-tavern/data",
			settingsFile: "/opt/vibe-tavern/.vibe-tavern-location.json",
			webBundleAnchor: "/opt/vibe-tavern",
		});
	});

	it("Windows installer (inno-setup): the OS per-user default, settings file a channel-scoped sibling of it", () => {
		const result = resolveLocationPolicy({ ...winBase, installKind: "inno-setup" });
		expect(result).toEqual({
			managed: true,
			decision: "channel-default",
			dataDir: "C:\\Users\\ada\\AppData\\Local\\VibeTavern",
			dbPath: "C:\\Users\\ada\\AppData\\Local\\VibeTavern\\vibe-tavern.db",
			channelDefaultDataDir: "C:\\Users\\ada\\AppData\\Local\\VibeTavern",
			settingsFile: "C:\\Users\\ada\\AppData\\Local\\VibeTavernLocation\\inno-setup.json",
			webBundleAnchor: "E:\\VibeTavern",
		});
	});

	it("desktop npm on Linux: per-user settings dir follows the OS casing convention (kebab)", () => {
		const result = expectManaged(resolveLocationPolicy({ ...linuxBase, installKind: "npm" }));
		expect(result.settingsFile).toBe("/home/ada/.local/share/vibe-tavern-location/npm.json");
		expect(result.dataDir).toBe("/home/ada/.local/share/vibe-tavern");
		expect(result.decision).toBe("channel-default");
	});

	it("desktop npm on macOS: per-user settings dir follows the Windows/macOS casing convention (Pascal)", () => {
		const result = expectManaged(
			resolveLocationPolicy({
				...linuxBase,
				platform: "darwin",
				installKind: "npm",
				osDefaultDataDir: "/Users/ada/Library/Application Support/VibeTavern",
			}),
		);
		expect(result.settingsFile).toBe("/Users/ada/Library/Application Support/VibeTavernLocation/npm.json");
		expect(result.dataDir).toBe("/Users/ada/Library/Application Support/VibeTavern");
	});
});

describe("unmanaged launch modes", () => {
	it("docker: managed switching unavailable, stable reason code, no paths resolved", () => {
		const result = resolveLocationPolicy({ ...winBase, installKind: "docker" });
		expect(result).toEqual({ managed: false, switchingUnavailableReason: "docker" });
		expect("dataDir" in result).toBe(false);
	});

	it("dev (bun-run prod/test-instance/web dev server family): reason code 'dev'", () => {
		const result = resolveLocationPolicy({ ...winBase, installKind: "dev" });
		expect(result).toEqual({ managed: false, switchingUnavailableReason: "dev" });
	});

	it("android: reason code 'android' — the APK keeps its private root", () => {
		const result = resolveLocationPolicy({ ...winBase, installKind: "android" });
		expect(result).toEqual({ managed: false, switchingUnavailableReason: "android" });
	});

	it("an unmanaged mode stays unmanaged even with a data override set — the override keeps today's meaning in the caller's own resolution", () => {
		const result = resolveLocationPolicy({
			...winBase,
			installKind: "docker",
			dataDirOverride: "F:\\vt-data",
		});
		expect(result).toEqual({ managed: false, switchingUnavailableReason: "docker" });
	});
});

describe("the working directory never moves a portable default", () => {
	it("Windows ZIP: same program directory from two different shell CWDs resolves the same data dir", () => {
		const fromDesktop = expectManaged(resolveLocationPolicy(winBase));
		const fromDownloads = expectManaged(
			resolveLocationPolicy({ ...winBase, workingDir: "C:\\Users\\ada\\Downloads" }),
		);
		expect(fromDownloads.dataDir).toBe(fromDesktop.dataDir);
		expect(fromDownloads.dataDir).toBe("E:\\VibeTavern\\data");
	});

	it("Linux standalone: ./data is anchored to the executable across CWD changes", () => {
		const a = expectManaged(resolveLocationPolicy(linuxBase));
		const b = expectManaged(resolveLocationPolicy({ ...linuxBase, workingDir: "/srv/anything" }));
		expect(b.dataDir).toBe(a.dataDir);
		expect(b.dataDir).toBe("/opt/vibe-tavern/data");
	});

	it("a RELATIVE data override resolves against the working directory — today's meaning at every seam", () => {
		const result = expectManaged(resolveLocationPolicy({ ...winBase, dataDirOverride: "picked-data" }));
		expect(result.decision).toBe("explicit-data-override");
		expect(result.dataDir).toBe(win32.resolve("C:\\Users\\ada\\Desktop", "picked-data"));
	});
});

describe("explicit overrides win", () => {
	it("an absolute data override beats a selected location and the channel default", () => {
		const result = expectManaged(
			resolveLocationPolicy({
				...winBase,
				installKind: "inno-setup",
				dataDirOverride: "F:\\elsewhere\\vt",
				selectedLocation: "G:\\chosen-library",
			}),
		);
		expect(result.decision).toBe("explicit-data-override");
		expect(result.dataDir).toBe("F:\\elsewhere\\vt");
		expect(result.channelDefaultDataDir).toBe("C:\\Users\\ada\\AppData\\Local\\VibeTavern");
	});

	it("an absolute data override beats the ZIP default", () => {
		const result = expectManaged(resolveLocationPolicy({ ...winBase, dataDirOverride: "F:\\vt-data" }));
		expect(result.decision).toBe("explicit-data-override");
		expect(result.dataDir).toBe("F:\\vt-data");
	});

	it("an absolute DB override re-points only the database — it may lie outside the data directory", () => {
		const result = expectManaged(
			resolveLocationPolicy({
				...winBase,
				installKind: "inno-setup",
				dbPathOverride: "H:\\dbs\\vibe-tavern.db",
			}),
		);
		expect(result.dataDir).toBe("C:\\Users\\ada\\AppData\\Local\\VibeTavern");
		expect(result.dbPath).toBe("H:\\dbs\\vibe-tavern.db");
	});

	it("a RELATIVE DB override resolves against rootDir — the runtime-store seam's meaning, never the CWD or the data dir", () => {
		const result = expectManaged(
			resolveLocationPolicy({
				...winBase,
				installKind: "inno-setup",
				dbPathOverride: "vt-db\\custom.db",
			}),
		);
		expect(result.dbPath).toBe(win32.resolve("C:\\vt-root", "vt-db\\custom.db"));
	});

	it("without a DB override the database follows the effective data root", () => {
		const result = expectManaged(resolveLocationPolicy({ ...winBase, dataDirOverride: "F:\\vt-data" }));
		expect(result.dbPath).toBe("F:\\vt-data\\vibe-tavern.db");
	});
});

describe("a selected location", () => {
	it("an absolute selected location wins over the channel default and keeps the per-user settings file where it was", () => {
		const result = expectManaged(
			resolveLocationPolicy({
				...winBase,
				installKind: "inno-setup",
				selectedLocation: "G:\\chosen-library",
			}),
		);
		expect(result.decision).toBe("selected-location");
		expect(result.dataDir).toBe("G:\\chosen-library");
		expect(result.channelDefaultDataDir).toBe("C:\\Users\\ada\\AppData\\Local\\VibeTavern");
		expect(result.settingsFile).toBe("C:\\Users\\ada\\AppData\\Local\\VibeTavernLocation\\inno-setup.json");
	});

	it("an absolute selected location wins over the ZIP default", () => {
		const result = expectManaged(
			resolveLocationPolicy({ ...linuxBase, selectedLocation: "/mnt/usb/vt-library" }),
		);
		expect(result.decision).toBe("selected-location");
		expect(result.dataDir).toBe("/mnt/usb/vt-library");
		expect(result.channelDefaultDataDir).toBe("/opt/vibe-tavern/data");
	});

	it("a RELATIVE selected location is ignored, never resolved against the shell CWD — guessing the user's library from the shell's directory is the silent replacement this plan forbids", () => {
		const result = expectManaged(resolveLocationPolicy({ ...winBase, selectedLocation: "somewhere\\vt-data" }));
		expect(result.decision).toBe("channel-default");
		expect(result.dataDir).toBe("E:\\VibeTavern\\data");
		expect(result.dataDir).not.toBe(win32.resolve("C:\\Users\\ada\\Desktop", "somewhere\\vt-data"));
	});

	it("a selected location and a DB override are independent axes", () => {
		const result = expectManaged(
			resolveLocationPolicy({
				...winBase,
				selectedLocation: "G:\\chosen-library",
				dbPathOverride: "H:\\dbs\\vibe-tavern.db",
			}),
		);
		expect(result.dataDir).toBe("G:\\chosen-library");
		expect(result.dbPath).toBe("H:\\dbs\\vibe-tavern.db");
	});
});

describe("a blank override is unset, never a path", () => {
	it("an EMPTY data override beside a selected location: the selection wins (win32)", () => {
		const result = expectManaged(
			resolveLocationPolicy({
				...winBase,
				installKind: "inno-setup",
				dataDirOverride: "",
				selectedLocation: "G:\\chosen-library",
			}),
		);
		expect(result.decision).toBe("selected-location");
		expect(result.dataDir).toBe("G:\\chosen-library");
	});

	it("a whitespace-only data override beside a selected location: the selection wins (posix)", () => {
		const result = expectManaged(
			resolveLocationPolicy({
				...linuxBase,
				installKind: "inno-setup",
				dataDirOverride: "   ",
				selectedLocation: "/mnt/usb/vt-library",
			}),
		);
		expect(result.decision).toBe("selected-location");
		expect(result.dataDir).toBe("/mnt/usb/vt-library");
	});

	it("a whitespace-only data override beside a channel default: the default wins (win32)", () => {
		const result = expectManaged(resolveLocationPolicy({ ...winBase, dataDirOverride: "   " }));
		expect(result.decision).toBe("channel-default");
		expect(result.dataDir).toBe("E:\\VibeTavern\\data");
		expect(result.dbPath).toBe("E:\\VibeTavern\\data\\vibe-tavern.db");
	});

	it("an EMPTY data override beside a channel default: the default wins (posix)", () => {
		const result = expectManaged(resolveLocationPolicy({ ...linuxBase, dataDirOverride: "" }));
		expect(result.decision).toBe("channel-default");
		expect(result.dataDir).toBe("/opt/vibe-tavern/data");
		expect(result.dbPath).toBe("/opt/vibe-tavern/data/vibe-tavern.db");
	});

	it("an EMPTY DB override beside a data override: the database follows the effective data root, the data decision untouched", () => {
		const result = expectManaged(
			resolveLocationPolicy({
				...winBase,
				dataDirOverride: "F:\\vt-data",
				dbPathOverride: "",
			}),
		);
		expect(result.decision).toBe("explicit-data-override");
		expect(result.dataDir).toBe("F:\\vt-data");
		expect(result.dbPath).toBe("F:\\vt-data\\vibe-tavern.db");
	});

	it("a whitespace-only DB override beside a channel default: the database follows the channel default (posix)", () => {
		const result = expectManaged(resolveLocationPolicy({ ...linuxBase, dbPathOverride: "   " }));
		expect(result.decision).toBe("channel-default");
		expect(result.dbPath).toBe("/opt/vibe-tavern/data/vibe-tavern.db");
	});
});

describe("the web bundle never follows the selected root", () => {
	it("with a data override on another drive the anchor stays the program directory", () => {
		const result = expectManaged(
			resolveLocationPolicy({ ...winBase, dataDirOverride: "F:\\elsewhere\\vt" }),
		);
		expect(result.webBundleAnchor).toBe("E:\\VibeTavern");
	});

	it("with a selected location the anchor stays the program directory", () => {
		const result = expectManaged(
			resolveLocationPolicy({ ...linuxBase, selectedLocation: "/mnt/usb/vt-library" }),
		);
		expect(result.webBundleAnchor).toBe("/opt/vibe-tavern");
	});
});
