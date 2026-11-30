import type { Dispatch, FormEvent, SetStateAction } from "react";
import { Link, useNavigate } from "react-router";
import { ConnectionCard } from "../components/ConnectionCard";
import type { AgentConfig, AgyStatus, CodexStatus, ConnectionStatus, MessageState, PiReviewerModelOption, UpdateProgress } from "../types";

export type SettingsPageProps = {
  cloudHost: string;
  config: AgentConfig;
  configured: boolean;
  connectionReady: boolean;
  connectionStatus: ConnectionStatus;
  runtimeAvailable: boolean;
  agyStatus?: AgyStatus;
  codexStatus?: CodexStatus;
  message: MessageState | null;
  reloading: boolean;
  reload: () => Promise<void>;
  version: Record<string, string>;
  workspaceRoots: string;
  saving: boolean;
  save: (event: FormEvent) => Promise<boolean>;
  setConfig: Dispatch<SetStateAction<AgentConfig>>;
  setWorkspaceRoots: Dispatch<SetStateAction<string>>;
  updating: boolean;
  updateProgress: UpdateProgress | null;
  checkForUpdate: () => Promise<void>;
  reviewerModels: PiReviewerModelOption[];
  reviewerModelsLoading: boolean;
  reviewerModelsError: string;
  piReviewerCatalogAvailable: boolean;
  reloadReviewerModels: () => void;
};

export function SettingsPage(props: SettingsPageProps) {
  const { config, configured, connectionReady, connectionStatus, runtimeAvailable, agyStatus, codexStatus, cloudHost, message, reloading, reload, save, saving, setConfig, setWorkspaceRoots, version, workspaceRoots, updating, updateProgress, checkForUpdate, reviewerModels, reviewerModelsLoading, reviewerModelsError, piReviewerCatalogAvailable, reloadReviewerModels } = props;
  const navigate = useNavigate();
  const providers = reviewerModels.filter((model, index) => reviewerModels.findIndex((candidate) => candidate.providerId === model.providerId) === index);
  const providerModels = reviewerModels.filter((model) => model.providerId === config.piApprovalReviewerProviderId);
  const configuredProviderAvailable = providers.some((model) => model.providerId === config.piApprovalReviewerProviderId);
  const configuredModelAvailable = providerModels.some((model) => model.modelId === config.piApprovalReviewerModelId);
  const reviewerSelectDisabled = !config.piApprovalReviewerEnabled || reviewerModelsLoading || !piReviewerCatalogAvailable || reviewerModels.length === 0;
  const reviewerToggleDisabled = !config.piApprovalReviewerEnabled && (reviewerModelsLoading || !piReviewerCatalogAvailable || reviewerModels.length === 0);
  const selectedReviewer = reviewerModels.find((model) => model.providerId === config.piApprovalReviewerProviderId && model.modelId === config.piApprovalReviewerModelId);
  const reviewerToggleHint = config.piApprovalReviewerEnabled
    ? selectedReviewer
      ? `Reviewing with ${selectedReviewer.name || selectedReviewer.modelId} (${selectedReviewer.providerName || selectedReviewer.providerId})`
      : "Select a provider and model below"
    : "External-file and shell approvals always ask you directly.";

  async function cancel() {
    await reload();
    navigate("/");
  }

  async function submit(event: FormEvent) {
    if (await save(event)) {
      navigate("/");
    }
  }

  return (
    <main className="shell settings-shell">
      <aside className="side-panel settings-summary">
        <ConnectionCard configured={configured} connectionReady={connectionReady} connectionStatus={connectionStatus} runtimeAvailable={runtimeAvailable} cloudHost={cloudHost} version={version} />
      </aside>

      <form className="panel" onSubmit={submit}>
        <div className="panel-head">
          <div>
            <p className="eyebrow">Settings</p>
            <h2>Connection & runtime</h2>
          </div>
          <div className="nav-actions">
            <button type="button" className="secondary" onClick={cancel} disabled={reloading || saving}>{reloading ? "Reloading..." : "Cancel"}</button>
            <Link className="button-link ghost" to="/">Dashboard</Link>
          </div>
        </div>

        <section className="form-section">
          <div className="section-copy">
            <h3>Cloud Connection</h3>
            <p>Paste the device registration values from the Web console. They stay on this machine.</p>
          </div>
          <div className="field-grid">
            <label className="field wide">
              <span>Cloud URL</span>
              <input value={config.cloudUrl} onChange={(event) => setConfig({ ...config, cloudUrl: event.target.value })} placeholder="https://cm.example.com" />
            </label>
            <label className="field">
              <span>Device ID</span>
              <input value={config.deviceId} onChange={(event) => setConfig({ ...config, deviceId: event.target.value })} placeholder="dev_xxx" />
            </label>
            <label className="field">
              <span>Device Token</span>
              <input type="password" value={config.deviceToken} onChange={(event) => setConfig({ ...config, deviceToken: event.target.value })} placeholder="token" />
            </label>
          </div>
        </section>

        <section className="form-section">
          <div className="section-copy">
            <h3>Workspace Access</h3>
            <p>Restrict remote operations to explicit local project roots. Use one path per line.</p>
          </div>
          <label className="field wide">
            <span>Workspace Roots</span>
            <textarea value={workspaceRoots} onChange={(event) => setWorkspaceRoots(event.target.value)} placeholder="/Users/you/project" rows={5} />
          </label>
        </section>

        <section className="form-section">
          <div className="section-copy">
            <h3>Antigravity</h3>
            <p>Optional Google Antigravity CLI backend. Install <code>agy</code> and sign in once with <code>agy acp --login</code>. Sessions choose this backend when they are created; the choice cannot be changed later.</p>
            <p>
              Status: {agyStatus ? `${agyStatus.state}${agyStatus.version ? ` · v${agyStatus.version}` : ""}${agyStatus.tier ? ` · ${agyStatus.tier}` : ""}${agyStatus.error ? ` · ${agyStatus.error}` : ""}` : "unknown"}
            </p>
          </div>
          <div className="field-grid">
            <label className="field wide">
              <span>agy binary path</span>
              <input
                value={config.agyBinaryPath || ""}
                onChange={(event) => setConfig({ ...config, agyBinaryPath: event.target.value })}
                placeholder="agy (from PATH)"
              />
            </label>
            <label className="toggle-card">
              <input
                type="checkbox"
                checked={Boolean(config.agySandbox)}
                onChange={(event) => setConfig({ ...config, agySandbox: event.target.checked })}
              />
              <span>Run agy with --sandbox</span>
            </label>
          </div>
        </section>

        <section className="form-section">
            <div className="section-copy">
                <h3>Codex</h3>
                <p>Optional OpenAI Codex CLI backend. Install <code>codex</code> and sign in once with <code>codex login</code>. Sessions choose this backend when they are created; the choice cannot be changed later.</p>
                <p>
                    Status: {codexStatus ? `${codexStatus.state}${codexStatus.version ? ` · v${codexStatus.version}` : ""}${codexStatus.tier ? ` · ${codexStatus.tier}` : ""}${codexStatus.error ? ` · ${codexStatus.error}` : ""}` : "unknown"}
                </p>
            </div>
            <div className="field-grid">
                <label className="field wide">
                    <span>codex binary path</span>
                    <input
                        value={config.codexBinaryPath || ""}
                        onChange={(event) => setConfig({ ...config, codexBinaryPath: event.target.value })}
                        placeholder="codex (from PATH)"
                    />
                </label>
                <label className="field wide">
                    <span>Codex sandbox policy</span>
                    <select
                        value={config.codexSandbox || "workspace-write"}
                        onChange={(event) => setConfig({ ...config, codexSandbox: event.target.value })}
                    >
                        <option value="workspace-write">workspace-write (default)</option>
                        <option value="read-only">read-only</option>
                        <option value="danger-full-access">danger-full-access</option>
                    </select>
                </label>
            </div>
        </section>

        {(
          <section className="form-section">
            <div className="section-copy">
              <h3>Approval Reviewer</h3>
              <p>Use a separate configured Pi model to review Pi, Antigravity, and Codex tool approvals first. Recent conversation text and the exact command or path are sent to that provider. The reviewer may allow once or defer to you; it can never reject a request. Failures always defer to you. Changes here apply on save without restarting the tunnel.</p>
            </div>
            <div className="field-grid">
              <label className={`toggle-card${reviewerToggleDisabled ? " disabled" : ""}`}>
                <input
                  type="checkbox"
                  checked={config.piApprovalReviewerEnabled}
                  disabled={reviewerToggleDisabled}
                  onChange={(event) => {
                    const enabled = event.target.checked;
                    const selectedAvailable = reviewerModels.some((model) => model.providerId === config.piApprovalReviewerProviderId && model.modelId === config.piApprovalReviewerModelId);
                    const fallback = reviewerModels[0];
                    setConfig({
                      ...config,
                      piApprovalReviewerEnabled: enabled,
                      piApprovalReviewerProviderId: enabled && !selectedAvailable && fallback ? fallback.providerId : config.piApprovalReviewerProviderId,
                      piApprovalReviewerModelId: enabled && !selectedAvailable && fallback ? fallback.modelId : config.piApprovalReviewerModelId,
                    });
                  }}
                />
                <span>
                  <strong>Enable LLM approval review</strong>
                  <small>{reviewerToggleHint}</small>
                </span>
              </label>
              <label className="field">
                <span>Reviewer Provider</span>
                <select
                  value={config.piApprovalReviewerProviderId}
                  onChange={(event) => {
                    const providerId = event.target.value;
                    const firstModel = reviewerModels.find((model) => model.providerId === providerId);
                    setConfig({ ...config, piApprovalReviewerProviderId: providerId, piApprovalReviewerModelId: firstModel?.modelId ?? "" });
                  }}
                  disabled={reviewerSelectDisabled}
                >
                  {!config.piApprovalReviewerProviderId && <option value="">Select a provider</option>}
                  {config.piApprovalReviewerProviderId && !configuredProviderAvailable && <option value={config.piApprovalReviewerProviderId}>{config.piApprovalReviewerProviderId} (unavailable)</option>}
                  {providers.map((model) => <option key={model.providerId} value={model.providerId}>{model.providerName ? `${model.providerName} (${model.providerId})` : model.providerId}</option>)}
                </select>
              </label>
              <label className="field">
                <span>Reviewer Model</span>
                <select
                  value={config.piApprovalReviewerModelId}
                  onChange={(event) => setConfig({ ...config, piApprovalReviewerModelId: event.target.value })}
                  disabled={reviewerSelectDisabled || !config.piApprovalReviewerProviderId}
                >
                  {!config.piApprovalReviewerModelId && <option value="">Select a model</option>}
                  {config.piApprovalReviewerModelId && !configuredModelAvailable && <option value={config.piApprovalReviewerModelId}>{config.piApprovalReviewerModelId} (unavailable)</option>}
                  {providerModels.map((model) => <option key={`${model.providerId}/${model.modelId}`} value={model.modelId}>{model.name ? `${model.name} (${model.modelId})` : model.modelId}</option>)}
                </select>
              </label>
              <label className="field">
                <span>Review Timeout (seconds)</span>
                <input
                  type="number"
                  min={1}
                  max={300}
                  step={1}
                  required={config.piApprovalReviewerEnabled}
                  disabled={!config.piApprovalReviewerEnabled}
                  value={config.piApprovalReviewerTimeoutSeconds}
                  onChange={(event) => setConfig({ ...config, piApprovalReviewerTimeoutSeconds: Number(event.target.value) })}
                />
              </label>
              <label className="field">
                <span>Max Concurrent Reviews</span>
                <input
                  type="number"
                  min={1}
                  max={64}
                  step={1}
                  value={config.piApprovalReviewerMaxConcurrent}
                  onChange={(event) => setConfig({ ...config, piApprovalReviewerMaxConcurrent: Number(event.target.value) })}
                />
              </label>
              <label className="field">
                <span>Review Queue Length</span>
                <input
                  type="number"
                  min={1}
                  max={256}
                  step={1}
                  value={config.piApprovalReviewerMaxQueued}
                  onChange={(event) => setConfig({ ...config, piApprovalReviewerMaxQueued: Number(event.target.value) })}
                />
              </label>
              <div className="actions">
                <button type="button" className="secondary" onClick={reloadReviewerModels} disabled={reviewerModelsLoading || !piReviewerCatalogAvailable}>
                  {reviewerModelsLoading ? "Loading models..." : "Reload models"}
                </button>
              </div>
              {!reviewerModelsLoading && reviewerModelsError && <p className="message error">Could not load Pi models: {reviewerModelsError}</p>}
              {!reviewerModelsLoading && !reviewerModelsError && !piReviewerCatalogAvailable && <p className="message">Start a Pi runtime with model invocation support to select a reviewer.</p>}
              {!reviewerModelsLoading && piReviewerCatalogAvailable && reviewerModels.length === 0 && <p className="message">No configured Pi models are available.</p>}
            </div>
          </section>
        )}

        <section className="form-section">
          <div className="section-copy">
            <h3>Diagnostics</h3>
            <p>Control whether troubleshooting records sent to Code Mirror Cloud may contain sensitive local data.</p>
          </div>
          <div className="field-grid">
            <label className="toggle-card">
              <input
                type="checkbox"
                checked={config.allowSensitiveLogUpload}
                onChange={(event) => setConfig({ ...config, allowSensitiveLogUpload: event.target.checked })}
              />
              <span>
                <strong>允许上传敏感日志</strong>
                <small>开启后，Pi 工具调用的命令、路径、写入内容、输出及真实错误详情可能上传到 Cloud，并可能包含业务数据、令牌或其他密钥。请仅在排障期间临时开启。</small>
              </span>
            </label>
          </div>
        </section>
        {version.updateUrl ? <section className="form-section compact-section">
          <div className="section-copy">
            <h3>Updates</h3>
            <p>Agent upgrades are checked automatically when a new release is available.</p>
          </div>
          <div className="actions">
            <button type="button" className="secondary" onClick={() => void checkForUpdate()} disabled={updating}>
              {updating ? updateButtonText(updateProgress) : "Check for updates"}
            </button>
            {updateProgress ? <p className={`message ${updateProgress.stage === "error" ? "error" : "success"}`}>
              {updateProgress.error || updateMessage(updateProgress)}
            </p> : null}
          </div>
        </section> : null}

        <div className="actions">
          <button type="submit" disabled={saving}>{saving ? "Saving..." : "Save & Apply"}</button>
          {message ? <p className={`message ${message.tone}`}>{message.text}</p> : null}
        </div>
      </form>
    </main>
  );
}

function updateMessage(progress: UpdateProgress): string {
  if (progress.stage === "up_to_date") return "You're up to date.";
  if (progress.stage === "restarting") return "Restarting to install update...";
  if (progress.stage === "completed") return "Update downloaded. Restarting...";
  if (progress.percent > 0) return `Downloading update: ${Math.round(progress.percent)}%.`;
  return progress.stage === "checking" ? "Checking for updates..." : "Downloading update...";
}

function updateButtonText(progress: UpdateProgress | null): string {
  return progress?.stage === "checking" ? "Checking..." : "Updating...";
}
