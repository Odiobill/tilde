import type { DaemonClient, SkillDraft, SkillsPreviewSaveResult } from '@tilde/protocol';

// Show untrusted Markdown literally, including control characters that could
// otherwise erase or reorder a terminal review.
export function literalReviewText(text: string): string {
  return text.replace(/[\u0000-\u0009\u000b-\u001f\u007f-\u009f\u202a-\u202e\u2066-\u2069]/g,
    (ch) => `\\u${ch.charCodeAt(0).toString(16).padStart(4, '0')}`);
}

export class SkillReview {
  private constructor(
    private readonly client: DaemonClient,
    public draft: SkillDraft,
    public text: string,
    public preview: SkillsPreviewSaveResult,
  ) {}

  static async open(client: DaemonClient, submissionId: string, conversationId?: string): Promise<SkillReview> {
    const offer = conversationId
      ? await client.call('skills.confirmSuccess', { conversationId, submissionId })
      : (await client.call('skills.offers', undefined)).offers.find((o) => o.submissionId === submissionId);
    if (!offer) throw new Error('No active offer. Specify --conversation <id> to confirm a completed result.');
    const { revision } = await client.call('context.get', { conversationId: offer.conversationId });
    const draft = await client.call('skills.draft', {
      submissionId, evidenceIds: offer.evidenceIds, contextRevision: revision,
    });
    const preview = await client.call('skills.previewSave', { reviewId: draft.reviewId, text: draft.text });
    return new SkillReview(client, draft, draft.text, preview);
  }

  get canGenerate(): boolean {
    return this.draft.requiresConsent && !this.draft.modelInvoked && this.text === this.draft.text;
  }

  async generate(): Promise<void> {
    if (!this.canGenerate) throw new Error('Open a fresh review to generate with a model.');
    const { reviewId, submissionId, provenance, contextRevision } = this.draft;
    this.draft = { ...this.draft, requiresConsent: false };
    const generated = await this.client.call('skills.draft', {
      submissionId, evidenceIds: provenance.evidenceIds, contextRevision, consent: true, reviewId,
    });
    this.draft = generated;
    await this.edit(generated.text);
  }

  async edit(text: string): Promise<void> {
    const preview = await this.client.call('skills.previewSave', { reviewId: this.draft.reviewId, text });
    this.preview = preview;
    this.text = text;
  }

  async save(enable: boolean) {
    if (!this.preview.valid || (this.preview.isReplacement && !this.preview.diff) ||
        this.preview.reviewId !== this.draft.reviewId) {
      throw new Error('Validate the full draft and any replacement diff before saving.');
    }
    return await this.client.call('skills.save', {
      reviewId: this.preview.reviewId, expectedDigest: this.preview.expectedDigest,
      text: this.text, enable,
    });
  }

  async discard(): Promise<void> {
    await this.client.call('skills.discard', { reviewId: this.draft.reviewId }).catch(() => undefined);
  }

  render(numbered = false): string {
    const { draft, preview } = this;
    const dest = draft.destination;
    const text = numbered
      ? this.text.split('\n').map((line, i) => `${i + 1} | ${line}`).join('\n')
      : this.text;
    return literalReviewText([
      `Conversation #${draft.conversationId} · submission ${draft.submissionId} · ${draft.evidenceTitle}`,
      `${dest.providerId} / ${dest.modelId} · ${dest.endpointId}`,
      draft.usageNotice,
      ...draft.sanitizedEvidence.map((item) => `[${item.id}] ${item.summary}`),
      '--- Draft SKILL.md ---', text,
      ...(preview.isReplacement ? [
        `--- Replacement diff · ${preview.existingDigest} ---`, preview.diff ?? 'Diff unavailable',
      ] : []),
      ...preview.errors.map((error) => `Error · ${error.message}`),
      ...preview.warnings.map((warning) => `Warning · ${warning.message}`),
      `${preview.valid ? 'Valid' : 'Invalid'} · ${preview.expectedDigest}`,
    ].join('\n'));
  }
}
