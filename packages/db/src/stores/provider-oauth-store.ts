import { PROVIDER_AUTH_KIND, PROVIDER_PLAN_BINDING_KIND, isProviderPlanBinding, isProviderPlanBindingId, type ProviderAuthorization } from '@vibe-tavern/domain';
import { and, asc, eq, isNull } from 'drizzle-orm';
import type { AppDb } from '../db-connection.js';
import { providerOAuthLinks, providerOAuthRegistrations, type providerProfiles } from '../db-schema.js';
import { resolveStoreRuntime, type StoreClock } from '../persistence.js';

type AuthorizationColumns = Pick<typeof providerProfiles.$inferSelect, 'authKind' | 'oauthAccountId' | 'oauthLinkId'>;

export function authorizationColumns(authorization: ProviderAuthorization): AuthorizationColumns {
  if (authorization.authKind === PROVIDER_AUTH_KIND.apiKey && authorization.planBinding === undefined) {
    return { authKind: authorization.authKind, oauthAccountId: null, oauthLinkId: null };
  }
  if (authorization.authKind === PROVIDER_AUTH_KIND.chatgptPlan && isProviderPlanBinding(authorization.planBinding)) {
    return {
      authKind: authorization.authKind,
      oauthAccountId: authorization.planBinding.accountId ?? null,
      oauthLinkId: authorization.planBinding.linkId ?? null,
    };
  }
  throw new Error('Invalid provider authorization');
}

export function readAuthorization({ authKind, oauthAccountId, oauthLinkId }: AuthorizationColumns): ProviderAuthorization {
  if (authKind === PROVIDER_AUTH_KIND.apiKey && oauthAccountId === null && oauthLinkId === null) return { authKind };
  if (authKind === PROVIDER_AUTH_KIND.chatgptPlan && (oauthAccountId === null) !== (oauthLinkId === null)) {
    const planBinding = oauthAccountId !== null
      ? { kind: PROVIDER_PLAN_BINDING_KIND.local, accountId: oauthAccountId }
      : { kind: PROVIDER_PLAN_BINDING_KIND.helper, linkId: oauthLinkId };
    if (isProviderPlanBinding(planBinding)) return { authKind, planBinding };
  }
  throw new Error('Invalid stored provider authorization');
}

export type ProviderOAuthRegistration = typeof providerOAuthRegistrations.$inferSelect;
export type ProviderOAuthLink = typeof providerOAuthLinks.$inferSelect;

type RegistrationIdentity = Pick<ProviderOAuthRegistration, 'id' | 'issuer' | 'subject' | 'clientId' | 'email' | 'displayLabel'>;
type LinkIdentity = Pick<ProviderOAuthLink, 'id' | 'alias' | 'remoteInstanceId' | 'localAccountId'>;

/** Token-free metadata only. No row in this store, by itself, grants use of a plan. */
export class ProviderOAuthStore {
  private readonly clock: StoreClock;

  constructor(private readonly db: AppDb, options?: { clock?: StoreClock }) {
    this.clock = resolveStoreRuntime(options).clock;
  }

  async getRegistration(id: string): Promise<ProviderOAuthRegistration | null> {
    return this.db.select().from(providerOAuthRegistrations).where(eq(providerOAuthRegistrations.id, id)).get() ?? null;
  }

  async listRegistrations(): Promise<ProviderOAuthRegistration[]> {
    return this.db.select().from(providerOAuthRegistrations)
      .orderBy(asc(providerOAuthRegistrations.createdAt), asc(providerOAuthRegistrations.id)).all();
  }

  async saveRegistration({ id, issuer, subject, clientId, email, displayLabel }: RegistrationIdentity): Promise<ProviderOAuthRegistration> {
    if (!isProviderPlanBindingId(id)) throw new Error('Invalid registration ID');
    const now = this.clock.now();
    const table = providerOAuthRegistrations;
    const row = this.db.insert(table)
      .values({ id, issuer, subject, clientId, email, displayLabel, createdAt: now, updatedAt: now })
      .onConflictDoUpdate({
        target: table.id,
        set: { email, displayLabel, updatedAt: now },
        setWhere: and(eq(table.issuer, issuer), eq(table.subject, subject), eq(table.clientId, clientId)),
      })
      .returning().get();
    if (!row) throw new Error('Registration identity cannot be changed');
    return row;
  }

  async markRegistrationSignedOut(id: string): Promise<void> {
    const now = this.clock.now();
    this.db.update(providerOAuthRegistrations).set({ signedOutAt: now, backgroundConsentAt: null, updatedAt: now })
      .where(eq(providerOAuthRegistrations.id, id)).run();
  }

  async markRegistrationSignedIn(id: string): Promise<void> {
    this.db.update(providerOAuthRegistrations).set({ signedOutAt: null, updatedAt: this.clock.now() })
      .where(eq(providerOAuthRegistrations.id, id)).run();
  }

  async acknowledgeRegistrationWelcome(id: string): Promise<void> {
    const now = this.clock.now();
    const table = providerOAuthRegistrations;
    this.db.update(table).set({ welcomeAcknowledgedAt: now, updatedAt: now })
      .where(and(eq(table.id, id), isNull(table.signedOutAt), isNull(table.welcomeAcknowledgedAt))).run();
  }

  async setRegistrationBackgroundConsent(id: string, enabled: boolean): Promise<ProviderOAuthRegistration | null> {
    const now = this.clock.now();
    const table = providerOAuthRegistrations;
    return this.db.update(table).set({ backgroundConsentAt: enabled ? now : null, updatedAt: now })
      .where(and(eq(table.id, id), enabled ? isNull(table.signedOutAt) : undefined)).returning().get() ?? null;
  }

  async getLink(id: string): Promise<ProviderOAuthLink | null> {
    return this.db.select().from(providerOAuthLinks).where(eq(providerOAuthLinks.id, id)).get() ?? null;
  }

  async listLinks(): Promise<ProviderOAuthLink[]> {
    return this.db.select().from(providerOAuthLinks).orderBy(asc(providerOAuthLinks.createdAt), asc(providerOAuthLinks.id)).all();
  }

  async saveLink({ id, alias, remoteInstanceId, localAccountId }: LinkIdentity): Promise<ProviderOAuthLink> {
    if (!isProviderPlanBindingId(id) || (localAccountId !== null && !isProviderPlanBindingId(localAccountId))) {
      throw new Error('Invalid helper link identity');
    }
    const now = this.clock.now();
    const table = providerOAuthLinks;
    const row = this.db.insert(table)
      .values({ id, alias, remoteInstanceId, localAccountId, createdAt: now, updatedAt: now })
      .onConflictDoUpdate({
        target: table.id,
        set: { alias, updatedAt: now },
        setWhere: and(
          eq(table.remoteInstanceId, remoteInstanceId),
          localAccountId === null ? isNull(table.localAccountId) : eq(table.localAccountId, localAccountId),
          isNull(table.revokedAt),
        ),
      })
      .returning().get();
    if (!row) throw new Error('Helper link identity cannot be changed or renewed after revocation');
    return row;
  }

  async revokeLink(id: string): Promise<void> {
    const now = this.clock.now();
    const table = providerOAuthLinks;
    this.db.update(table).set({ revokedAt: now, backgroundConsentAt: null, updatedAt: now })
      .where(and(eq(table.id, id), isNull(table.revokedAt))).run();
  }

  async setLinkBackgroundConsent(id: string, enabled: boolean): Promise<ProviderOAuthLink | null> {
    const now = this.clock.now();
    const table = providerOAuthLinks;
    return this.db.update(table).set({ backgroundConsentAt: enabled ? now : null, updatedAt: now })
      .where(and(eq(table.id, id), enabled ? isNull(table.revokedAt) : undefined)).returning().get() ?? null;
  }
}
