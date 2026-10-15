import type { Dispatch, FormEvent, SetStateAction } from "react";
import { Link, useNavigate } from "react-router";
import { ConnectionCard } from "../components/ConnectionCard";
import type { AgentConfig, ConnectionStatus, MessageState, PiReviewerModelOption, UpdateProgress } from "../types";

export type SettingsPageProps = {
  cloudHost: string;
  config: AgentConfig;
  configured: boolean;
  connectionReady: boolean;
  connectionStatus: ConnectionStatus;
  runtimeAvailable: boolean;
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
  const { config, configured, connectionReady, connectionStatus, runtimeAvailable, cloudHost, message, reloading, reload, save, saving, setConfig, setWorkspaceRoots, version, workspaceRoots, updating, updateProgress, checkForUpdate, reviewerModels, reviewerModelsLoading, reviewerModelsError, piReviewerCatalogAvailable, reloadReviewerModels } = props;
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
            <h3>Coding Backend</h3>
            <p>Select the backend this device runs. It must match the backend chosen when the device was registered in the Web console.</p>
          </div>
          <div className="field-grid">
            <label className="field">
              <span>Backend</span>
               <select value={config.backendKind} onChange={(event) => setConfig({ ...config, backendKind: event.target.value as AgentConfig["backendKind"] })}>
                 <option value="opencode">OpenCode</option>
                 <option value="pi">Pi</option>
                 <option value="hybrid">OpenCode + Pi</option>
               </select>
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

        {(config.backendKind === "pi" || config.backendKind === "hybrid") && (
          <section className="form-section">
            <div className="section-copy">
              <h3>Pi Approval Reviewer</h3>
              <p>Use a separate configured Pi model to review external-file and shell approvals. Recent conversation text and the exact command or path are sent to that provider. The reviewer may allow once or defer to you; it can never reject a request. Failures always defer to you. Changes here apply on save without restarting the tunnel.</p>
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

         {(config.backendKind === "opencode" || config.backendKind === "hybrid") && (
           <section className="form-section">
             <div className="section-copy">
               <h3>Opencode Runtime</h3>
               <p>The Agent starts one shared local opencode serve behind the tunnel. Keep the host loopback-only.</p>
             </div>
             <div className="field-grid three">
               <label className="field">
                 <span>Opencode Path</span>
                 <input value={config.opencodePath} onChange={(event) => setConfig({ ...config, opencodePath: event.target.value })} />
               </label>
               <label className="field">
                 <span>Opencode Host</span>
                 <input value={config.opencodeHost} onChange={(event) => setConfig({ ...config, opencodeHost: event.target.value })} />
               </label>
               <label className="field">
                 <span>Port Base</span>
                 <input type="number" value={config.portBase} onChange={(event) => setConfig({ ...config, portBase: Number(event.target.value) })} />
               </label>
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
        <section className="form-section compact-section">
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
        </section>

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
