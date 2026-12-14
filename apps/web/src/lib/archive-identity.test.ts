/**
 * archiveIdentity tests (OF-7, with the pre-OF-7 rules pinned first): the
 * approved rules in their order of precedence — the update's own copy by
 * name, a pre-restore copy by kind, then the automatic backups, then the
 * checked-when-chosen fallback for anything else.
 *
 * The characterization block pins the rules AS THEY WERE before OF-7 (the
 * approved copy of SU-11/C2): every automatic backup's row said "database
 * only" — the same sentence for a copy written before OF-4 and for one
 * written after it, whatever it carried. OF-7 keeps every rule here at its
 * boundary and changes exactly one input: an automatic backup's row now says
 * what THAT copy's own manifest says it carries (the wire read from the
 * archive itself) — a copy since OF-4 (db-and-files) carries the database
 * with the themes and the skills, one from before OF-4 (db-only) the
 * database alone, and a manifest that could not be read or trusted falls
 * back to the checked-when-chosen sentence, exactly as before.
 */
import { describe, expect, it } from "bun:test";
import { ARCHIVE_CONTENT_KEYS, ARCHIVE_IDENTITY_KEYS, archiveIdentity, type ArchiveRowFacts } from "./archive-identity.js";

function facts(overrides: Partial<ArchiveRowFacts> = {}): ArchiveRowFacts {
	return {
		name: "auto-2026-12-01T00-00-00-000Z.vtbackup",
		kind: "auto-backup",
		manifestKind: null,
		...overrides,
	};
}

describe("archiveIdentity — the rules every archive row renders (SU-11/C2, unchanged)", () => {
	it("the update's own copy wins BY NAME and says it carries everything", () => {
		const identity = archiveIdentity(
			facts({ name: "pre-unification-restore-point.vtbackup", kind: "other" }),
			"pre-unification-restore-point.vtbackup",
		);
		expect(identity.identityKey).toBe("updatePoint");
		expect(ARCHIVE_IDENTITY_KEYS.updatePoint).toBe("recovery_backup_update_point");
		expect(identity.contentKey).toBe("full");
	});

	it("a pre-restore copy by kind says it carries everything", () => {
		const identity = archiveIdentity(facts({ name: "pre-restore-2026-12-02T00-00-00-000Z.vtbackup", kind: "pre-restore" }), null);
		expect(identity.identityKey).toBe("preRestore");
		expect(ARCHIVE_IDENTITY_KEYS.preRestore).toBe("recovery_backup_pre_restore");
		expect(identity.contentKey).toBe("full");
	});

	it("anything that is not an automatic backup is checked only when chosen", () => {
		expect(archiveIdentity(facts({ name: "custom-collection.vtbackup", kind: "other" }), null).contentKey).toBe("unknown");
		expect(ARCHIVE_CONTENT_KEYS.unknown).toBe("recovery_backup_unknown_content");
	});
});

describe("archiveIdentity — an automatic backup's row says what THAT copy carries (OF-7)", () => {
	it("a copy made before OF-4 (manifest db-only) says the database alone", () => {
		const identity = archiveIdentity(facts({ manifestKind: "db-only" }), null);
		expect(identity.identityKey).toBeNull();
		expect(identity.contentKey).toBe("dbOnly");
		expect(ARCHIVE_CONTENT_KEYS.dbOnly).toBe("recovery_backup_db_only");
	});

	it("a copy made since OF-4 (manifest db-and-files) says the database with the themes and the skills", () => {
		const identity = archiveIdentity(facts({ manifestKind: "db-and-files" }), null);
		expect(identity.identityKey).toBeNull();
		expect(identity.contentKey).toBe("dbAndFiles");
		expect(ARCHIVE_CONTENT_KEYS.dbAndFiles).toBe("recovery_backup_db_and_files");
	});

	it("a manifest that could not be read or trusted falls back to checked-when-chosen", () => {
		expect(archiveIdentity(facts({ manifestKind: null }), null).contentKey).toBe("unknown");
	});

	it("labels new automatic archives with avatar coverage without changing older labels", () => {
		expect(archiveIdentity(facts({ manifestKind: "db-files-and-avatars" }), null).contentKey).toBe("dbFilesAndAvatars");
		expect(ARCHIVE_CONTENT_KEYS.dbFilesAndAvatars).toBe("recovery_backup_db_files_and_avatars");
	});

	it("a manifest that parses says what it says — full on an auto-named file renders the everything sentence", () => {
		expect(archiveIdentity(facts({ manifestKind: "full" }), null).contentKey).toBe("full");
	});

	it("the name-match and pre-restore rules win over the manifest fact", () => {
		// The update's copy and a pre-restore archive carry everything by rule;
		// the manifest kind cannot demote them.
		expect(
			archiveIdentity(facts({ name: "pre-unification-restore-point.vtbackup", kind: "other", manifestKind: "db-only" }), "pre-unification-restore-point.vtbackup")
				.contentKey,
		).toBe("full");
		expect(
			archiveIdentity(facts({ name: "pre-restore-2026-12-02T00-00-00-000Z.vtbackup", kind: "pre-restore", manifestKind: "db-only" }), null)
				.contentKey,
		).toBe("full");
	});
});
