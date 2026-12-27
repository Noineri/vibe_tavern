// hygiene:allow-abs-path-inputs — execPaths are classifier inputs (dev/prod/install detection), never loaded
import { describe, expect, it } from "bun:test";
import { DATA_DIRECTORY_INSTALL_KINDS } from "@vibe-tavern/api-contracts";
import {
	canSelfUpdateInstallKind,
	classifyInstallKind,
	detectInstallKind,
	type InstallKind,
} from "../src/domain/update/install-kind.js";
import { UpdateOrchestrator } from "../src/domain/update/update-orchestrator.js";

const baseInput = {
	declaredKind: undefined,
	dockerEnv: undefined,
	isCompiled: true,
	platform: "linux" as const,
	execPath: "/home/user/vibe-tavern/vibe-tavern",
	hasInnoMarker: false,
};

describe("the contract derivation (DS-3b)", () => {
	it("InstallKind IS the contract's DataDirectoryInstallKind — the kinds list written once, in the contract", () => {
		// The type-level half is the compiler's: the assignment below only
		// compiles when every contract kind is an InstallKind (and the union
		// is an alias of the contract's, so no kind exists outside the list);
		// the value pin names the six kinds the list carried when the
		// derivation landed — the same six the self-update policy test below
		// pins as values.
		const contractKinds: readonly InstallKind[] = DATA_DIRECTORY_INSTALL_KINDS;
		expect([...contractKinds].sort()).toEqual(["android", "dev", "docker", "inno-setup", "npm", "standalone"]);
	});
});

describe("classifyInstallKind", () => {
	it("returns 'npm' when the build declares it, on inputs that would otherwise read as 'standalone'", () => {
		// This is the case that matters: build-npm-dist.ts defines
		// VIBE_TAVERN_VERSION (so isCompiled is true) and the bundle runs under
		// the user's own bun (so execPath is ~/.bun/bin/bun and no marker
		// exists). Without the declared kind this input classifies as
		// "standalone", which would point the binary-swap updater at ~/.bun/bin.
		const result = classifyInstallKind({
			...baseInput,
			declaredKind: "npm",
			isCompiled: true,
			execPath: "/home/user/.bun/bin/bun",
		});
		expect(result).toBe("npm");
	});

	it("lets the declared kind win over an inferred docker signal", () => {
		// The declare comes from the build, the env var from the environment.
		// A stray VIBE_TAVERN_DOCKER in a user's shell must not re-label an
		// npm install as Docker and hand it the wrong update strategy.
		const result = classifyInstallKind({
			...baseInput,
			declaredKind: "npm",
			dockerEnv: "1",
		});
		expect(result).toBe("npm");
	});

	it("returns 'android' when the native build declares it before runtime inference", () => {
		const result = classifyInstallKind({
			...baseInput,
			declaredKind: "android",
			dockerEnv: "1",
			isCompiled: false,
		});
		expect(result).toBe("android");
	});

	it("ignores an unrecognised declared kind and falls back to inference", () => {
		const result = classifyInstallKind({ ...baseInput, declaredKind: "homebrew" });
		expect(result).toBe("standalone");
	});

	it("returns 'docker' when VIBE_TAVERN_DOCKER=1, even in a non-compiled (dev-like) runtime", () => {
		const result = classifyInstallKind({
			...baseInput,
			dockerEnv: "1",
			isCompiled: false,
		});
		expect(result).toBe("docker");
	});

	it("returns 'docker' when VIBE_TAVERN_DOCKER=1 even on Windows with Program Files path", () => {
		const result = classifyInstallKind({
			...baseInput,
			dockerEnv: "1",
			platform: "win32",
			execPath: "C:\\Program Files\\Vibe Tavern\\vibe-tavern.exe",
		});
		expect(result).toBe("docker");
	});

	it("returns 'dev' when not compiled and not docker", () => {
		const result = classifyInstallKind({ ...baseInput, isCompiled: false });
		expect(result).toBe("dev");
	});

	it("returns 'inno-setup' when the marker file is present, regardless of platform/path", () => {
		const result = classifyInstallKind({
			...baseInput,
			platform: "win32",
			execPath: "D:\\Apps\\Vibe Tavern\\vibe-tavern.exe",
			hasInnoMarker: true,
		});
		expect(result).toBe("inno-setup");
	});

	it("falls back to Program-Files path heuristic when marker is absent (legacy Inno installs)", () => {
		const result = classifyInstallKind({
			...baseInput,
			platform: "win32",
			execPath: "C:\\Program Files\\Vibe Tavern\\vibe-tavern.exe",
			hasInnoMarker: false,
		});
		expect(result).toBe("inno-setup");
	});

	it("returns 'standalone' for compiled Linux binary outside any install marker", () => {
		const result = classifyInstallKind({
			...baseInput,
			platform: "linux",
			execPath: "/home/user/Downloads/vibe-tavern",
		});
		expect(result).toBe("standalone");
	});

	it("returns 'standalone' for compiled Windows exe outside Program Files (zip extract)", () => {
		const result = classifyInstallKind({
			...baseInput,
			platform: "win32",
			execPath: "C:\\Users\\user\\Desktop\\Vibe Tavern\\Vibe Tavern.exe",
		});
		expect(result).toBe("standalone");
	});

	it("does not false-positive a zip extracted under Program Files when marker is absent — path heuristic wins by design (admin perms block self-update anyway)", () => {
		// Documents intentional trade-off: marker check is the primary signal,
		// path heuristic catches legacy Inno installs. A zip extracted to
		// Program Files will read as "inno-setup" — conservative (shows the
		// GH-fallback button instead of in-app update). Acceptable because
		// self-update against admin-protected dirs would fail regardless.
		const result = classifyInstallKind({
			...baseInput,
			platform: "win32",
			execPath: "C:\\Program Files\\VibeTavernZip\\Vibe Tavern.exe",
			hasInnoMarker: false,
		});
		expect(result).toBe("inno-setup");
	});
});

describe("self-update install-kind policy", () => {
	it("allows only standalone and npm installs to self-update", () => {
		expect(canSelfUpdateInstallKind("standalone")).toBe(true);
		expect(canSelfUpdateInstallKind("npm")).toBe(true);
		expect(canSelfUpdateInstallKind("android")).toBe(false);
		expect(canSelfUpdateInstallKind("docker")).toBe(false);
		expect(canSelfUpdateInstallKind("inno-setup")).toBe(false);
		expect(canSelfUpdateInstallKind("dev")).toBe(false);
	});

	it("refuses every non-self-updatable kind before starting an update pipeline", () => {
		const cases = [
			["android", "Self-update is unavailable for android installations."],
			["docker", "Self-update is unavailable for docker installations."],
			["inno-setup", "Self-update is unavailable for inno-setup installations."],
			["dev", "Self-update is unavailable in dev builds."],
		] as const;

		for (const [kind, reason] of cases) {
			const result = new UpdateOrchestrator(() => kind).triggerUpdate();
			expect(result).toEqual({ accepted: false, reason });
		}
	});
});

describe("detectInstallKind (live)", () => {
	it("returns 'docker' when VIBE_TAVERN_DOCKER=1 is set, regardless of compile state", () => {
		const prev = process.env.VIBE_TAVERN_DOCKER;
		process.env.VIBE_TAVERN_DOCKER = "1";
		try {
			expect(detectInstallKind()).toBe("docker");
		} finally {
			if (prev === undefined) delete process.env.VIBE_TAVERN_DOCKER;
			else process.env.VIBE_TAVERN_DOCKER = prev;
		}
	});

	it("returns 'dev' when neither docker nor compiled (the bun-run-dev case)", () => {
		const prev = process.env.VIBE_TAVERN_DOCKER;
		delete process.env.VIBE_TAVERN_DOCKER;
		try {
			expect(detectInstallKind()).toBe("dev");
		} finally {
			if (prev !== undefined) process.env.VIBE_TAVERN_DOCKER = prev;
		}
	});
});
