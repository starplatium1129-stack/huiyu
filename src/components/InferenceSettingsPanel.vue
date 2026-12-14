<template>
  <section id="control-inference" class="panel-card inference-settings" aria-labelledby="inference-settings-title">
    <header class="inference-heading">
      <h2 id="inference-settings-title" tabindex="-1">{{ videoSetupRequested ? '视频引擎设置' : '原生绘图' }}</h2>
      <div v-if="snapshot" class="inference-status-strip">
        <span class="inference-chip">
          <ArchiveIcon name="gear" />
          {{ engineLabel(videoSetupRequested ? snapshot.active.videoEngine : snapshot.active.engine) }}
        </span>
        <span v-if="!videoSetupRequested && snapshot.active.engine === 'native' && (!sdCppCore?.installed || pythonAccelerationConfigured)" class="inference-chip inference-chip--accent">
          <ArchiveIcon name="lightning" />
          {{ activeAccelerationBadge }}
        </span>
      </div>
    </header>

    <p v-if="!isLocal" class="inference-muted">请在运行绘遇的电脑上修改引擎设置。</p>

    <template v-else>
      <p v-if="error" role="alert" class="inference-banner inference-banner--error">
        <ArchiveIcon name="warning" />
        <span>{{ error }}</span>
      </p>
      <button v-if="error && !snapshot" class="btn btn-ghost btn-sm" type="button" :disabled="loading" @click="retrySettings">重新读取推理设置</button>
      <p v-if="notice" role="status" class="inference-banner">
        <ArchiveIcon name="info" />
        <span>{{ notice }}</span>
      </p>

      <template v-if="snapshot">
        <div v-if="setupFeedbackHidden && (setup.error.value || setup.operationUncertain.value)" class="inference-banner inference-banner--error inference-recovery">
          <ArchiveIcon name="warning" />
          <span role="alert">{{ setup.error.value || '上次准备进度尚未确认。' }}</span>
          <button v-if="setup.operationUncertain.value" class="btn btn-ghost btn-sm" type="button" :disabled="setup.checking.value" @click="setup.reconcile">
            {{ setup.checking.value ? '核对中…' : '继续核对进度' }}
          </button>
        </div>
        <section v-if="!videoSetupRequested" class="inference-perf-card inference-core" aria-labelledby="inference-core-title">
          <div class="inference-card-head">
            <h3 id="inference-core-title">零 Python 原生核心（sd.cpp）</h3>
            <span v-if="sdCppCore" class="inference-chip" role="status">{{ sdCppCoreBadge }}</span>
          </div>
          <p v-if="sdCppCore" class="inference-core-note">
            {{ sdCppCore.installed ? '零 Python 原生核心就绪 · 支持 Anima / MOSS / 视频 / 4x 放大'
              : `${sdCppCore.outdated ? '更新至' : '安装'} ${sdCppCore.release}（约 ${formatSetupBytes(sdCppCore.downloadBytes)}${sdCppCore.outdated ? '，替换旧版核心' : ''}）· 解锁 MOSS Spectrum、Anima TeaCache 与内置 4x 放大` }}
          </p>
          <p v-else class="inference-core-note" role="status">{{ setup.checking.value ? '正在检查原生核心…' : '暂未读取到原生核心状态。' }}</p>
          <p v-if="sdCppCore?.acceleration" class="inference-core-note">
            {{ sdCppCore.acceleration.architecture }} 单架构加速包 · {{ sdCppCore.acceleration.installed ? '已就绪' : formatSetupBytes(sdCppCore.acceleration.downloadBytes) }}
          </p>
          <p v-if="coreBlocker" class="inference-core-note" role="status">{{ coreBlocker }}</p>
          <div class="inference-inline-actions">
            <button v-if="coreAttempted && setup.operationUncertain.value && !setup.operation.value" class="btn btn-primary btn-sm" type="button" :disabled="setup.checking.value" @click="setup.reconcile">继续核对进度</button>
            <button v-else-if="sdCppCore && (!sdCppCore.installed || sdCppCore.acceleration?.installed === false)" class="btn btn-primary btn-sm" type="button"
              :disabled="!canInstallSdCppCore" aria-describedby="inference-core-consent" @click="installCore">
              {{ sdCppCore.installed ? '准备本机加速包' : sdCppCore.outdated ? '一键更新核心' : '一键安装核心' }}
            </button>
            <button v-else-if="!sdCppCore" class="btn btn-ghost btn-sm" type="button" :disabled="setup.checking.value" @click="setup.recheck">重新检查核心</button>
            <button class="btn btn-ghost btn-sm" type="button" @click="openSetupDrawer(true)">管理免 Python 模型</button>
          </div>
          <p v-if="sdCppCore && (!sdCppCore.installed || sdCppCore.acceleration?.installed === false)" id="inference-core-consent" class="inference-core-note">
            点击安装或更新即同意下载并接受 <a v-if="sdCppLicense" :href="sdCppLicense" target="_blank" rel="noopener noreferrer">sd.cpp 许可</a><span v-else>sd.cpp 许可</span>。
          </p>
          <SetupTransferProgress v-if="coreProgressAtTop && coreOperation?.status === 'running'" :title="runnerOperation ? '安装或升级原生推理器' : '准备 sd.cpp 核心'" :phase="setupTransferPhase(coreOperation)"
            :received="coreOperation.downloadedBytes" :total="coreOperation.totalBytes" :current-file="coreOperation.currentFile" :message="setup.message.value || coreOperation.message">
            <button v-if="setup.operationUncertain.value" class="btn btn-quiet btn-sm" type="button" :disabled="setup.checking.value" @click="setup.reconcile">继续核对进度</button>
            <button v-else class="btn btn-quiet btn-sm" type="button" :disabled="!setup.canCancel.value" @click="setup.cancel">{{ ['pending', 'accepted'].includes(setup.cancelState.value) ? '正在取消…' : '取消准备' }}</button>
          </SetupTransferProgress>
          <p v-if="setup.error.value && feedbackInCore" class="inference-inline-error" role="alert">{{ setup.error.value }}</p>
          <details v-if="nativeRunners" class="inference-runners-drawer">
            <StudioDisclosureSummary>
              <span>共享 CUDA 与原生推理器</span>
              <span class="inference-chip inference-summary-meta">{{ nativeRunnersSummary }}</span>
            </StudioDisclosureSummary>
            <div class="inference-runners-list" data-disclosure-content>
              <div class="inference-runner-row">
                <div class="inference-runner-copy">
                  <strong>{{ nativeRunners.cudaRuntime.label }}</strong>
                  <small>
                    {{ cudaRuntimeSubtitle }}
                  </small>
                </div>
                <div class="inference-inline-actions">
                  <span class="inference-chip">{{ cudaRuntimeBadge }}</span>
                  <button
                    v-if="!nativeRunners.cudaRuntime.installed || nativeRunners.cudaRuntime.outdated || nativeRunners.cudaRuntime.legacyAdopted"
                    class="btn btn-ghost btn-sm"
                    type="button"
                    :disabled="!setup.canInstallRunner('cuda-runtime')"
                    @click="installUnifiedRunner('cuda-runtime')"
                  >
                    {{ nativeRunners.cudaRuntime.legacyAdopted ? '归入共享目录' : nativeRunners.cudaRuntime.outdated ? '升级运行库' : '安装运行库' }}
                  </button>
                  <button
                    v-if="nativeRunners.cudaRuntime.canRollback"
                    class="btn btn-quiet btn-sm"
                    type="button"
                    :disabled="!setup.canRollbackRunner('cuda-runtime')"
                    @click="rollbackUnifiedRunner('cuda-runtime')"
                  >
                    回滚至 v{{ nativeRunners.cudaRuntime.previousVersion }}
                  </button>
                </div>
              </div>
              <div v-for="runner in nativeRunners.runners" :key="runner.id" class="inference-runner-row">
                <div class="inference-runner-copy">
                  <strong>{{ runner.label }}</strong>
                  <small>{{ runnerSubtitle(runner) }}</small>
                </div>
                <div class="inference-inline-actions">
                  <span class="inference-chip">{{ runnerBadge(runner) }}</span>
                  <button
                    v-if="runner.manifestAvailable && (!runner.installed || runner.outdated)"
                    class="btn btn-ghost btn-sm"
                    type="button"
                    :disabled="!setup.canInstallRunner(runner.id)"
                    @click="installUnifiedRunner(runner.id)"
                  >
                    {{ runner.outdated ? '升级' : '安装' }}
                  </button>
                  <button
                    v-if="runner.canRollback"
                    class="btn btn-quiet btn-sm"
                    type="button"
                    :disabled="!setup.canRollbackRunner(runner.id)"
                    @click="rollbackUnifiedRunner(runner.id)"
                  >
                    回滚至 v{{ runner.previousVersion }}
                  </button>
                </div>
              </div>
            </div>
          </details>
        </section>
        <MuseRelayConnection v-if="snapshot.museRelayUrl" :key="snapshot.museRelayUrl" :url="snapshot.museRelayUrl" />

        <section v-if="snapshot.active.remoteServe" class="inference-connection" aria-label="本机远程绘图">
          <div v-if="snapshot.remoteAddress" class="inference-actions">
            <div class="inference-address">
              <span class="inference-kicker">本机远程绘图地址</span>
              <code>{{ snapshot.remoteAddress }}</code>
            </div>
            <div class="inference-inline-actions">
              <StudioCopyButton class="btn btn-ghost btn-sm" label="复制地址"
                :content-key="snapshot.remoteAddress" :action="() => copyText(snapshot?.remoteAddress ?? '')" />
              <StudioCopyButton class="btn btn-quiet btn-sm" label="复制连接密钥"
                :content-key="snapshot.active.remoteKey" :action="() => copyText(snapshot?.active.remoteKey ?? '')" />
            </div>
          </div>
          <template v-else>
            <p role="status">
              {{ !snapshot.remoteListening ? '远程绘图端口未监听，请检查端口占用。'
                : loading ? '正在读取远程地址…'
                : snapshot.remoteAddress === undefined ? '当前网关未提供远程地址。'
                : `端口 ${snapshot.active.remotePort} 已监听，配置 Tailscale 转发后刷新。` }}
            </p>
            <div v-if="snapshot.remoteListening && snapshot.remoteAddress === null" class="inference-actions">
              <StudioCopyButton class="btn btn-ghost btn-sm" label="复制转发命令"
                :content-key="remoteForwardCommand" :action="() => copyText(remoteForwardCommand)" />
              <button class="btn btn-quiet btn-sm" type="button" :disabled="loading || saving" @click="refresh">刷新地址</button>
            </div>
          </template>
        </section>

        <AvailableDrawingModels v-if="showAvailableModels" :active="active" :key="snapshot.active.engine" :provider="snapshot.active.engine" :revision="modelsRevision" @local="openSetupDrawer()" @manage="openSetupDrawer()" />

        <!-- First-time / video / remote-override setup stays prominent at the top -->
        <div v-if="localPreparationVisited && setupProminent" v-show="showLocalSetup" ref="setupLanding" tabindex="-1">
          <AsyncPanel :loader="loadInferenceSetup" label="原生引擎准备" v-slot="{ component }">
            <component :is="component" :configured="snapshot.configured" :setup="setup" :core-progress-at-top="coreProgressAtTop" @prepared="fillPreparedPaths" />
          </AsyncPanel>
        </div>

        <!-- Primary visible control surface: Speed & Memory (layout-first, minimal copy) -->
        <form v-if="!videoSetupRequested && draft.engine === 'native'" class="inference-perf-card" aria-labelledby="inference-perf-title" @submit.prevent="saveSettings">
          <div class="inference-card-head">
            <h3 id="inference-perf-title">性能与加速</h3>
            <button class="btn btn-quiet btn-sm" type="button" :disabled="probing || loading" @click="runDiagnose">
              <ArchiveIcon name="health" />
              {{ probing ? '探测中…' : probe ? '重测硬件' : '探测显卡' }}
            </button>
          </div>

          <div class="inference-memory-grid">
            <fieldset class="inference-group" :disabled="controlsLocked || isOverridden('memoryPolicy')">
              <legend class="inference-legend">Anima 显存</legend>
              <div class="studio-segments studio-segments--compact" role="radiogroup" aria-label="Anima 显存策略">
                <AnimatedSelection target="[aria-checked='true']" />
                <button
                  v-for="opt in animaMemorySegments"
                  :key="opt.value"
                  type="button"
                  role="radio"
                  :tabindex="draft.memoryPolicy === opt.value ? 0 : -1"
                  :aria-checked="draft.memoryPolicy === opt.value"
                  :disabled="controlsLocked || isOverridden('memoryPolicy')"
                  @click="draft.memoryPolicy = opt.value"
                >{{ opt.label }}</button>
              </div>
            </fieldset>

            <fieldset class="inference-group" :disabled="controlsLocked || isOverridden('adapterMemoryPolicy')">
              <legend class="inference-legend">MOSS / Qwen / 视频显存</legend>
              <div class="studio-segments studio-segments--compact" role="radiogroup" aria-label="其他模型显存策略">
                <AnimatedSelection target="[aria-checked='true']" />
                <button
                  v-for="opt in adapterMemorySegments"
                  :key="opt.value"
                  type="button"
                  role="radio"
                  :tabindex="draft.adapterMemoryPolicy === opt.value ? 0 : -1"
                  :aria-checked="draft.adapterMemoryPolicy === opt.value"
                  :disabled="controlsLocked || isOverridden('adapterMemoryPolicy')"
                  @click="draft.adapterMemoryPolicy = opt.value"
                >{{ opt.label }}</button>
              </div>
            </fieldset>
          </div>

          <div v-if="probe" class="inference-probe-strip" role="status">
            <span class="inference-chip">
              <ArchiveIcon name="success" />
              {{ deviceLabel }}
            </span>
            <span v-if="probe.probe.accelerationCapabilities" class="inference-chip">
              Python Anima 推荐：{{ accelerationShortLabel(probe.probe.accelerationCapabilities.recommended) }}
            </span>
          </div>
          <p v-if="probeError" role="alert" class="inference-inline-error">{{ probeError }}</p>

          <details class="inference-acceleration" :open="!sdCppCore?.installed || pythonAccelerationConfigured">
            <StudioDisclosureSummary>
              <span>Python 版 Anima 加速档位</span>
              <span class="inference-chip inference-summary-meta">{{ accelerationShortLabel(draft.acceleration) }}</span>
            </StudioDisclosureSummary>
            <fieldset class="inference-group" :disabled="controlsLocked || isOverridden('acceleration')">
              <legend class="inference-legend">Anima 加速</legend>
              <div class="studio-segments inference-accel-grid" role="radiogroup" aria-label="Anima 加速档位">
                <AnimatedSelection target="[aria-checked='true']" />
                <StudioTooltip v-for="tier in accelerationTiers" :key="tier.value" :content="tierDisabledReason(tier.value) || tier.tooltip" anchor>
                  <button
                    type="button"
                    role="radio"
                    class="inference-tier-btn"
                    :tabindex="accelerationTabindex(tier.value)"
                    :aria-checked="draft.acceleration === tier.value"
                    :disabled="controlsLocked || isOverridden('acceleration') || !!tierDisabledReason(tier.value)"
                    @click="draft.acceleration = tier.value"
                  >
                    <span class="inference-tier-name">{{ tier.label }}</span>
                    <span class="inference-tier-tag">{{ tierTag(tier) }}</span>
                  </button>
                </StudioTooltip>
              </div>
              <p class="inference-core-note">这些 PyTorch 档位用于 Python 版 Anima。零 Python 模型用 sd.cpp 原生运行，支持 CUDA SageAttention、MOSS Spectrum 与 Anima EasyCache。</p>
              <div v-if="isLegacyAcceleration" class="inference-legacy-row">
                <span>当前沿用旧档位：<code>{{ accelerationShortLabel(draft.acceleration) }}</code></span>
                <button class="btn btn-ghost btn-sm" type="button" :disabled="controlsLocked || isOverridden('acceleration')" @click="draft.acceleration = 'auto'">
                  切到自动优选
                </button>
              </div>
            </fieldset>
          </details>
        </form>

        <!-- Contextual commit / restart bar: only surfaces when action is needed -->
        <div v-if="dirty || snapshot.restartRequired || blocked || snapshot.environmentOverrides.length" class="inference-commit-bar" role="status">
          <div class="inference-commit-copy">
            <span v-if="blocked">模型准备中，完成后可修改设置</span>
            <span v-else-if="dirty">有未保存修改 · 保存后重启生效</span>
            <span v-else-if="snapshot.restartRequired">新设置已保存，重启后生效</span>
            <span v-if="snapshot.environmentOverrides.length" class="inference-override-note">
              启动项固定：{{ snapshot.environmentOverrides.join(' · ') }}
            </span>
          </div>
          <div class="inference-inline-actions">
            <button v-if="dirty" class="btn btn-quiet btn-sm" type="button" :disabled="saving || restarting" @click="resetDraft">撤销</button>
            <button v-if="dirty" class="btn btn-primary btn-sm" type="button" :disabled="controlsLocked" @click="saveSettings">
              {{ saving ? '保存中…' : '保存设置' }}
            </button>
            <button v-else-if="snapshot.restartRequired && desktop?.restartForSetup" class="btn btn-primary btn-sm" type="button"
              :disabled="blocked || loading || setupBusy || restarting" @click="restartSetup">
              <ArchiveIcon name="refresh" />
              {{ restarting ? '正在重启…' : remoteRestart ? '重启并检查远端' : '立即重启生效' }}
            </button>
          </div>
        </div>

        <!-- Secondary disclosures -->
        <details v-if="showLocalSetup && !setupProminent" ref="setupDrawer" class="inference-drawer" :open="setupDrawerOpen" @toggle="onSetupDrawerToggle">
          <StudioDisclosureSummary>
            <span>安装与管理模型</span>
            <span class="inference-summary-meta">底模 · 蒙版 · 放大 · LoRA</span>
          </StudioDisclosureSummary>
          <div class="inference-drawer-body" data-disclosure-content>
            <AsyncPanel v-if="localPreparationVisited" :loader="loadInferenceSetup" label="原生引擎准备" v-slot="{ component }">
              <component :is="component" :configured="snapshot.configured" :setup="setup" :core-progress-at-top="coreProgressAtTop" @prepared="fillPreparedPaths" />
            </AsyncPanel>
          </div>
        </details>

        <details id="control-remote" ref="remoteDetails" class="inference-drawer" :open="videoSetupRequested">
          <StudioDisclosureSummary>
            <span>{{ videoSetupRequested ? '视频与绘图引擎' : '引擎与远程连接' }}</span>
            <span class="inference-summary-meta">{{ engineSummaryMeta }}</span>
          </StudioDisclosureSummary>
          <form class="inference-form" aria-label="引擎与远程连接" data-disclosure-content @submit.prevent="saveSettings">
            <fieldset class="inference-group inference-paths" :disabled="controlsLocked || isOverridden('engine')">
              <legend class="inference-legend">绘图引擎</legend>
              <div class="studio-segments studio-segments--compact" role="radiogroup" aria-label="绘图引擎">
                <AnimatedSelection target="[aria-checked='true']" />
                <button
                  v-for="opt in engineOptions"
                  :key="opt.value"
                  type="button"
                  role="radio"
                  :tabindex="draft.engine === opt.value ? 0 : -1"
                  :aria-checked="draft.engine === opt.value"
                  :disabled="controlsLocked || isOverridden('engine')"
                  @click="draft.engine = opt.value"
                >{{ opt.label }}</button>
              </div>
            </fieldset>

            <fieldset class="inference-group inference-paths" :disabled="controlsLocked">
              <legend class="inference-legend">故事短片视频引擎</legend>
              <div class="studio-segments studio-segments--compact" role="radiogroup" aria-label="视频引擎">
                <AnimatedSelection target="[aria-checked='true']" />
                <button
                  v-for="opt in videoEngineOptions"
                  :key="opt.value"
                  type="button"
                  role="radio"
                  :tabindex="draft.videoEngine === opt.value ? 0 : -1"
                  :aria-checked="draft.videoEngine === opt.value"
                  :disabled="controlsLocked"
                  @click="draft.videoEngine = opt.value"
                >{{ opt.label }}</button>
              </div>
            </fieldset>

            <div v-if="draft.engine === 'remote'" class="inference-field inference-paths">
              <label for="inference-remote-url">远程绘遇地址</label>
              <input id="inference-remote-url" v-model.trim="draft.remoteUrl" class="input input-mono" type="url" name="remoteUrl" required
                placeholder="http://100.x.x.x:3211" autocomplete="off" autocapitalize="off" spellcheck="false"
                :disabled="controlsLocked" />
            </div>

            <label v-if="draft.engine === 'native'" class="inference-remote-toggle inference-paths">
              <input v-model="draft.remoteServe" type="checkbox" :disabled="controlsLocked" />
              <span>允许其他绘遇连接本机出图</span>
            </label>

            <div v-if="draft.engine === 'native' && draft.remoteServe" class="inference-field">
              <label for="inference-remote-port">监听端口</label>
              <input id="inference-remote-port" v-model.number="draft.remotePort" class="input input-mono" type="number" min="1" max="65535" :disabled="controlsLocked" />
            </div>

            <div v-if="draft.engine === 'remote' || draft.remoteServe" class="inference-field inference-paths">
              <label for="inference-remote-key">连接密钥（64 位十六进制）</label>
              <div class="inference-key-row">
                <input id="inference-remote-key" v-model.trim="draft.remoteKey" class="input input-mono" :type="showRemoteKey ? 'text' : 'password'"
                  name="remoteKey" required minlength="64" maxlength="64" pattern="[0-9A-Fa-f]{64}"
                  autocomplete="off" autocapitalize="off" spellcheck="false" :disabled="controlsLocked" />
                <button class="btn btn-quiet btn-sm" type="button" @click="showRemoteKey = !showRemoteKey">{{ showRemoteKey ? '隐藏' : '显示' }}</button>
                <button v-if="draft.remoteServe" class="btn btn-quiet btn-sm" type="button" :disabled="controlsLocked" @click="generateRemoteKey">生成</button>
              </div>
            </div>

            <div v-if="videoSetupRequested || draft.engine === 'remote'" class="inference-actions">
              <button v-if="videoSetupRequested" class="btn btn-quiet btn-sm" type="button" :disabled="blocked || loading || saving || setupBusy" @click="openVideoPaths">配置模型路径</button>
              <RouterLink v-if="videoSetupRequested" class="btn btn-quiet btn-sm" :to="videoReturnTarget">返回故事短片</RouterLink>
              <button v-if="draft.engine === 'remote' && !showLocalPreparation" class="btn btn-quiet btn-sm" type="button" :disabled="saving || restarting" @click="openLocalPreparation">准备本机模型</button>
            </div>
          </form>
        </details>

        <details class="inference-drawer inference-resource-drawer" :open="advancedOpen" @toggle="advancedOpen = ($event.target as HTMLDetailsElement).open">
          <StudioDisclosureSummary>
            <span>本机资源与路径</span>
            <span v-if="resourceSummaryMeta" class="inference-summary-meta">{{ resourceSummaryMeta }}</span>
          </StudioDisclosureSummary>
          <div class="inference-drawer-body" data-disclosure-content>
            <section v-if="discovery" class="inference-scan" aria-labelledby="inference-reuse-title">
              <div class="inference-scan-copy">
                <h4 id="inference-reuse-title">本机扫描</h4>
                <span class="inference-chip">{{ discovery.modelCount }} 底模</span>
                <span class="inference-chip">{{ discovery.loraCount }} LoRA</span>
              </div>
              <div class="inference-inline-actions">
                <button class="btn btn-quiet btn-sm" type="button" :disabled="blocked || loading || saving || setupBusy" @click="refresh">重新扫描</button>
                <button class="btn btn-primary btn-sm" type="button" :disabled="blocked || loading || saving || setupBusy || dirty || !discovery.canAdopt || !adoptionChanges" @click="adoptSettings">
                  {{ saving ? '保存中…' : !discovery.canAdopt ? '待补齐' : adoptionChanges ? '采用路径' : '已采用' }}
                </button>
              </div>
              <p v-if="discovery.missing.length" class="inference-missing">尚缺：{{ discovery.missing.join(' · ') }}</p>
            </section>

            <form class="inference-path-grid" aria-label="本机绝对路径" @submit.prevent="saveSettings">
              <fieldset v-for="group in pathGroups" :key="group.title" class="inference-path-card">
                <legend>{{ group.title }}</legend>
                <div v-for="field in group.fields" :key="field.key" class="inference-field">
                  <label :for="field.id">
                    <span>{{ field.label }}</span>
                    <span v-if="diagnostics && field.key !== 'adapterPython'" class="inference-dot" :data-ok="diagnostics.files[field.key]">
                      {{ diagnostics.files[field.key] ? '就绪' : '缺失' }}
                    </span>
                  </label>
                  <input :id="field.id" v-model="draft[field.key]" class="input input-mono" type="text"
                    :disabled="controlsLocked || isOverridden(field.key)" spellcheck="false" autocomplete="off" />
                </div>
              </fieldset>
              <button v-if="pathDirty" class="inference-path-save btn btn-primary btn-sm" type="submit" :disabled="controlsLocked">
                {{ saving ? '保存中…' : '保存设置' }}
              </button>
            </form>

            <details v-if="discovery?.pythonCandidates?.length" class="inference-python-reuse">
              <StudioDisclosureSummary>使用已有 Python 环境</StudioDisclosureSummary>
              <div class="inference-python-list" data-disclosure-content>
                <p class="inference-missing">仅采用信任的环境。采用后重启运行时。</p>
                <div v-for="candidate in discovery.pythonCandidates" :key="candidate.python" class="inference-python-row">
                  <div class="inference-address">
                    <strong>{{ candidate.anima && candidate.adapters ? 'Anima · 图像与视频适配器' : candidate.anima ? 'Anima' : candidate.adapters ? '图像与视频适配器' : 'CUDA PyTorch · 缺少扩展依赖' }}</strong>
                    <code>{{ candidate.python }}</code>
                  </div>
                  <button v-if="candidate.anima || candidate.adapters" class="btn btn-quiet btn-sm" type="button"
                    :disabled="blocked || loading || saving || setupBusy || dirty || !canAdoptPython(candidate)" @click="adoptPython(candidate)">
                    采用此 Python
                  </button>
                </div>
              </div>
            </details>
          </div>
        </details>

        <details class="inference-drawer" :open="diagnosticsOpen" @toggle="diagnosticsOpen = ($event.target as HTMLDetailsElement).open">
          <StudioDisclosureSummary>
            <span>诊断与依赖详情</span>
            <span v-if="diagnosticsSummaryMeta" class="inference-summary-meta">{{ diagnosticsSummaryMeta }}</span>
          </StudioDisclosureSummary>
          <div class="inference-drawer-body" data-disclosure-content>
            <div class="inference-actions">
              <button class="btn btn-ghost btn-sm" type="button" :disabled="probing" @click="runDiagnose">
                <ArchiveIcon name="health" />
                {{ probing ? '检查中…' : '检查 Anima 依赖与设备' }}
              </button>
            </div>
            <p v-if="diagnostics && diagnostics.configuration !== 'valid'" role="alert" class="inference-inline-error">{{ diagnostics.message }}</p>
            <p v-if="probeError" role="alert" class="inference-inline-error">{{ probeError }}</p>
            <div v-if="probe" class="inference-deps-grid" role="status">
              <div class="inference-dep-item" v-for="(version, name) in probe.probe.dependencies" :key="name">
                <span class="inference-dep-name">{{ name }}</span>
                <code class="inference-dep-ver">{{ version }}</code>
              </div>
            </div>
          </div>
        </details>
      </template>

      <p v-else-if="loading" class="inference-muted" role="status">正在读取推理设置…</p>
    </template>
  </section>
</template>

<script setup lang="ts">
import { computed, nextTick, onMounted, ref, watch } from 'vue'
import { useRoute } from 'vue-router'
import { formatSetupBytes, setupTransferPhase, videoReturnLocation } from '@/utils/localSetupPreparation'
import StudioCopyButton from '@/components/ui/StudioCopyButton.vue'
import StudioDisclosureSummary from '@/components/ui/StudioDisclosureSummary.vue'
import StudioTooltip from '@/components/ui/StudioTooltip.vue'
import AnimatedSelection from '@/components/visual/AnimatedSelection.vue'
import ArchiveIcon from '@/components/visual/ArchiveIcon.vue'
import AsyncPanel from '@/components/ui/AsyncPanel.vue'
import AvailableDrawingModels from '@/components/control/AvailableDrawingModels.vue'
import SetupTransferProgress from '@/components/control/SetupTransferProgress.vue'
import MuseRelayConnection from '@/components/control/MuseRelayConnection.vue'
import { getDesktopCapabilities } from '@/platform/desktop/capabilities'
import { flushProfileWrites } from '@/platform/web/profileStorage'
import { copyText } from '@/utils/clipboard'
const loadInferenceSetup = () => import('./InferenceSetupPanel.vue')
import type { NativeRunnerId, NativeRunnerStatus, PreparedInferencePaths } from '@/api/inferenceSetupApi'
import type { AnimaAcceleration } from '@/types/anima'
import { useInferenceSettings } from '@/composables/useInferenceSettings'
import { useInferenceSetup } from '@/composables/useInferenceSetup'

const { isLocal, draft, snapshot, diagnostics, discovery, adoptionChanges, adopt, adoptPython, canAdoptPython, loading, saving, error, notice, dirty, refresh, save, resetDraft, probe, probing, probeError, diagnose } = useInferenceSettings()
const props = defineProps<{ active: boolean; blocked: boolean; settingsRevision: number }>()
const route = useRoute()
const videoSetupRequested = computed(() => route.query.videoSetup === '1')
const requestedModel = computed(() => typeof route.query.model === 'string' ? route.query.model : '')
const videoReturnTarget = computed(() => videoReturnLocation(route.query))
const emit = defineEmits<{ busy: [value: boolean]; configured: []; ready: [] }>()
const remoteDetails = ref<HTMLDetailsElement | null>(null)
const desktop = getDesktopCapabilities()
const showLocalPreparation = ref(false), restarting = ref(false)
const setupDrawerOpen = ref(false)
const setupDrawer = ref<HTMLDetailsElement | null>(null), setupLanding = ref<HTMLElement | null>(null)
const setup = useInferenceSetup(computed(() => snapshot.value?.configured ?? draft),
  computed(() => props.blocked || loading.value || saving.value || dirty.value || restarting.value),
  activated, requestedModel, videoSetupRequested)
const { sdCppCore, coreOperation, canInstallSdCppCore, nativeRunners, runnerOperation } = setup
const setupWorking = computed(() => setup.busy.value || setup.inspecting.value || setup.activating.value || setup.restarting.value || setup.workspaceSaving.value)
const setupBusy = computed(() => setupWorking.value || setup.checking.value || setup.operationUncertain.value)
const modelsRevision = ref(0), coreAttempted = ref(false)
const sdCppLicense = computed(() => sdCppCore.value?.sources?.find(source => source.licenseUrl)?.licenseUrl)
const sdCppCoreBadge = computed(() => {
  const core = sdCppCore.value
  if (core?.installed) return `已就绪 · ${core.backend === 'cuda' ? 'CUDA 12' : 'Vulkan'}`
  return core?.outdated ? '发现旧版 · 建议更新' : '未安装 · 免装 Python'
})
const coreBlocker = computed(() => {
  const core = sdCppCore.value, plan = setup.plan.value
  if (!core || core.installed) return ''
  if (setup.workspacePending.value) return 'AI 工作区已更改，重启绘遇后可在新目录安装。'
  if (!core.supported) return core.reason || '此设备暂不支持自动安装原生核心。'
  if (plan?.freeBytes == null) return '请先在模型管理中选择可写的 AI 工作区。'
  if (plan.freeBytes < core.requiredBytes) return `工作区空间不足 · 需要 ${formatSetupBytes(core.requiredBytes)} · 当前可用 ${formatSetupBytes(plan.freeBytes)}`
  return ''
})
function installCore() {
  coreAttempted.value = true
  void setup.installSdCppCore()
}
function installUnifiedRunner(id: NativeRunnerId) {
  coreAttempted.value = true
  void setup.installNativeRunner(id)
}
function rollbackUnifiedRunner(id: NativeRunnerId) {
  coreAttempted.value = true
  void setup.rollbackNativeRunner(id)
}
const nativeRunnersSummary = computed(() => {
  const data = nativeRunners.value
  if (!data) return ''
  const ready = data.runners.filter(r => r.installed).length
  const arch = data.architecture ? `${data.architecture} · ` : ''
  return `${arch}已就绪 ${ready}/${data.runners.length}`
})
const cudaRuntimeBadge = computed(() => {
  const cuda = nativeRunners.value?.cudaRuntime
  if (!cuda) return ''
  if (cuda.installed && cuda.legacyAdopted) return `兼容复用 · v${cuda.activeVersion ?? cuda.targetVersion}`
  if (cuda.installed && !cuda.outdated) return `已就绪 · v${cuda.activeVersion ?? cuda.targetVersion}`
  if (cuda.outdated) return `可升级至 v${cuda.targetVersion}`
  return cuda.supported ? '待安装' : '需 NVIDIA CUDA'
})
const cudaRuntimeSubtitle = computed(() => {
  const cuda = nativeRunners.value?.cudaRuntime
  if (!cuda) return ''
  if (cuda.legacyAdopted) return `已复用旧版 sd.cpp 内 ${cuda.dllCount} 个校验 DLL，归入共享目录免重下`
  if (cuda.installed && !cuda.outdated) return `sd.cpp · H3 · VoxCPM2 共享 ${cuda.dllCount} 个已校验 CUDA DLL`
  return cuda.downloadBytes > 0 ? `需下载 ${formatSetupBytes(cuda.downloadBytes)} · 供全部原生引擎复用` : '支持本地零拷贝复用'
})
function runnerBadge(runner: NativeRunnerStatus): string {
  if (runner.installed && runner.legacyAdopted) return '本地兼容版'
  if (runner.installed && !runner.outdated) return runner.activeVersion ? `v${runner.activeVersion} · 已就绪` : '已就绪'
  if (runner.installed && runner.outdated) return `可升级至 v${runner.targetVersion ?? ''}`
  if (!runner.supported) return '架构不支持'
  return runner.manifestAvailable ? '未安装' : '待随版发布'
}
function runnerSubtitle(runner: NativeRunnerStatus): string {
  const arch = runner.architecture ? `${runner.architecture} · ` : ''
  if (runner.installed && !runner.outdated) {
    return runner.legacyAdopted ? `${arch}沿用旧目录二进制，保留原模型兼容` : `${arch}SHA-256 校验与防写租约保护`
  }
  if (!runner.manifestAvailable) return `${arch}当前版本尚未附带此架构的在线分发包`
  return runner.downloadBytes > 0
    ? `${arch}下载 ${formatSetupBytes(runner.downloadBytes)} · 原子切换支持回滚`
    : `${arch}可原地升级并保留上一版本回滚`
}
const controlsLocked = computed(() => props.blocked || loading.value || saving.value || setupBusy.value || restarting.value)
const isOverridden = (key: string) => snapshot.value?.environmentOverrides.includes(key) ?? false
const pythonAccelerationConfigured = computed(() => Boolean(snapshot.value && (
  snapshot.value.configured.acceleration !== 'auto' || snapshot.value.active.acceleration !== 'auto' || isOverridden('acceleration')
)))
const remoteRestart = computed(() => snapshot.value?.restartRequired && snapshot.value.configured.engine === 'remote')
const showLocalSetup = computed(() => !!snapshot.value && (videoSetupRequested.value || draft.engine !== 'remote' || showLocalPreparation.value))
const setupNeedsAttention = computed(() =>
  videoSetupRequested.value
  || route.hash === '#control-image-resources'
  || typeof route.query.resource === 'string'
  || typeof route.query.model === 'string'
  || diagnostics.value?.configuration === 'invalid'
  || (diagnostics.value ? (!diagnostics.value.files.modelsRoot || !diagnostics.value.files.python && !sdCppCore.value?.installed) : false),
)
const setupProminent = computed(() =>
  setupNeedsAttention.value
  || draft.engine !== 'native',
)
const coreProgressAtTop = computed(() => !videoSetupRequested.value
  && (coreAttempted.value || !showLocalSetup.value || !setupProminent.value && !setupDrawerOpen.value))
// Recovery also runs before the model drawer is opened, including on remote
// setups. Keep its error and retry reachable without mounting the hidden panel.
const feedbackInCore = computed(() => !!coreOperation.value || coreAttempted.value && !setup.operation.value || !setup.plan.value)
const setupFeedbackHidden = computed(() => !feedbackInCore.value &&
  (!showLocalSetup.value || !setupProminent.value && !setupDrawerOpen.value))
const showAvailableModels = computed(() => {
  const current = snapshot.value
  if (!current || current.restartRequired || dirty.value || videoSetupRequested.value) return false
  return current.active.engine === 'native' || current.active.engine === 'remote' && !showLocalPreparation.value
})
const localPreparationVisited = ref(false)
watch([showLocalSetup, setupProminent, setupDrawerOpen], ([visible, prominent, open]) => {
  if (visible && (prominent || open)) localPreparationVisited.value = true
}, { immediate: true })
const zeroPythonFilterRequested = ref(false)
async function openSetupDrawer(zeroPython = false) {
  showLocalPreparation.value = true
  setupDrawerOpen.value = true
  if (zeroPython) zeroPythonFilterRequested.value = true
  await nextTick()
  const target = setupDrawer.value?.querySelector('summary') ?? setupLanding.value
  target?.scrollIntoView({ block: 'start', behavior: 'instant' })
  target?.focus({ preventScroll: true })
}
watch([zeroPythonFilterRequested, setup.locked, setup.plan], ([requested, locked, plan]) => {
  if (!requested || locked || !plan) return
  zeroPythonFilterRequested.value = false
  void setup.selectModelMode(true)
})
watch(() => !!snapshot.value, ready => { if (ready && isLocal) void setup.recheck() })
let appliedModelQuery: string | null = null
watch([requestedModel, videoSetupRequested, setup.locked, setup.plan], ([requested, video, locked, plan]) => {
  const value = video && !plan?.models.some(model => model.family === 'video' && model.id === requested)
    ? (setup.selectedModel.value?.family === 'video' ? '' : plan?.models.find(model => model.family === 'video')?.id) : requested
  if (!value) { appliedModelQuery = null; return }
  if (!locked && plan?.models.some(model => model.id === value) && value !== appliedModelQuery) {
    appliedModelQuery = value
    if (setup.modelId.value !== value) void setup.selectModel(value)
  }
})
watch(setup.operation, operation => {
  if (operation?.status === 'running' && !coreOperation.value) {
    showLocalPreparation.value = true
    setupDrawerOpen.value = true
    coreAttempted.value = false
  }
})
function onSetupDrawerToggle(event: Event) {
  setupDrawerOpen.value = (event.target as HTMLDetailsElement).open
}
const remoteForwardCommand = computed(() => {
  const port = snapshot.value?.active.remotePort
  return port ? `tailscale serve --bg --tcp=${port} tcp://127.0.0.1:${port}` : ''
})
watch([setupWorking, saving, restarting], values => emit('busy', values.some(Boolean)), { immediate: true })

let openedRemote = ''
watch([() => route.hash, remoteDetails, snapshot], ([hash, details, settings]) => {
  if (hash !== '#control-remote') {
    openedRemote = ''
    return
  }
  if (!details || !settings || openedRemote === route.fullPath) return
  openedRemote = route.fullPath
  details.open = true
  showLocalPreparation.value = false
  if (!dirty.value && !setupWorking.value && !settings.environmentOverrides.includes('engine')) {
    if (settings.configured.remoteServe) draft.remoteKey = ''
    draft.engine = 'remote'
  }
}, { immediate: true })
watch([remoteDetails, remoteRestart], ([details, pending]) => { if (details && pending) details.open = true })

function openLocalPreparation() {
  const configured = snapshot.value?.configured
  if (configured && draft.engine === 'remote' && configured.engine !== 'remote' && !remoteRestart.value) {
    Object.assign(draft, { engine: configured.engine, remoteServe: configured.remoteServe, remoteUrl: configured.remoteUrl, remoteKey: configured.remoteKey })
  }
  showLocalPreparation.value = true
}

async function restartSetup() {
  if (!desktop?.restartForSetup || props.blocked || setupBusy.value || restarting.value || !snapshot.value?.restartRequired || dirty.value) return
  restarting.value = true; error.value = ''
  try {
    await flushProfileWrites()
    await desktop.restartForSetup()
  } catch (cause) {
    error.value = cause instanceof Error ? cause.message : '重启未完成，请退出后重新打开绘遇'
  } finally { restarting.value = false }
}

watch(() => props.settingsRevision, () => { void refresh() })
async function saveSettings() {
  if (props.blocked || setupBusy.value) return
  await save()
  if (!error.value) emit('configured')
}
async function adoptSettings() {
  if (props.blocked || setupBusy.value) return
  await adopt()
  if (!error.value) emit('configured')
}
function activated() { modelsRevision.value++; void refresh(); emit('configured') }
async function runDiagnose() {
  await diagnose()
}

const advancedOpen = ref(false)
const diagnosticsOpen = ref(false)
async function openVideoPaths() {
  advancedOpen.value = true
  await nextTick()
  const field = document.querySelector<HTMLElement>('#inference-modelsRoot:not(:disabled), #inference-adapter-python:not(:disabled)')
  field?.scrollIntoView({ block: 'center', behavior: 'instant' })
  field?.focus({ preventScroll: true })
}
const pathDirty = computed(() => !!snapshot.value && (['modelsRoot', 'lorasRoot', 'python', 'adapterPython', 'worker'] as const).some(key => draft[key] !== snapshot.value!.configured[key]))
watch(pathDirty, changed => { if (changed) advancedOpen.value = true })
watch([() => diagnostics.value?.configuration === 'invalid', probeError], ([invalid, failure]) => {
  if (invalid || failure) diagnosticsOpen.value = true
})

function retrySettings(event: MouseEvent) {
  (event.currentTarget as HTMLElement).closest('section')?.querySelector<HTMLElement>('h2')?.focus({ preventScroll: true })
  void refresh()
}
function fillPreparedPaths(paths: PreparedInferencePaths) {
  for (const key of ['python', 'worker', 'modelsRoot', 'lorasRoot'] as const) draft[key] = paths[key]
  advancedOpen.value = true
  notice.value = '已填入准备好的路径，保存并重启后生效。'
}

const showRemoteKey = ref(false)
function generateRemoteKey() {
  const bytes = crypto.getRandomValues(new Uint8Array(32))
  draft.remoteKey = Array.from(bytes, byte => byte.toString(16).padStart(2, '0')).join('')
  showRemoteKey.value = true
}
watch(() => draft.engine, engine => { if (engine !== 'native') draft.remoteServe = false })

const engineOptions = [
  { value: 'native', label: '本机原生' },
  { value: 'remote', label: '远程绘遇' },
  { value: 'comfy', label: 'ComfyUI' },
] as const
const videoEngineOptions = [
  { value: 'native', label: '本机原生' },
  { value: 'comfy', label: 'ComfyUI' },
] as const

interface AccelerationTier {
  value: AnimaAcceleration
  label: string
  tag: string
  tooltip: string
}
const accelerationTiers: readonly AccelerationTier[] = [
  { value: 'auto', label: '自动', tag: '推荐', tooltip: '自动检测显卡与内核，匹配本机最快档位' },
  { value: 'compiled-fused-sage', label: '极速', tag: '40系 · ~2×', tooltip: '编译 + SageAttention + LoRA 融合（需 RTX 40 系）' },
  { value: 'compiled-fused', label: '编译', tag: '通用加速', tooltip: '编译 + LoRA 融合（30/40/50 系 CUDA + Triton）' },
  { value: 'native', label: '兼容', tag: '构图/草图', tooltip: '原生计算；使用草图控制或 AMD/Intel 显卡时选择' },
]

const isLegacyAcceleration = computed(() => draft.acceleration === 'sage' || draft.acceleration === 'compiled-sage')

function accelerationTabindex(value: AnimaAcceleration): number {
  if (draft.acceleration === value) return 0
  if (isLegacyAcceleration.value && value === 'auto') return 0
  return -1
}

function tierDisabledReason(value: AnimaAcceleration): string {
  const caps = probe.value?.probe.accelerationCapabilities
  if (!caps || value === 'auto' || value === 'native') return ''
  if (value === 'compiled-fused-sage' && !caps.sage) {
    return caps.computeCapability && (caps.computeCapability[0] !== 8 || caps.computeCapability[1] !== 9)
      ? '当前显卡非 RTX 40 系（SM89）'
      : '当前运行库未安装 SageAttention / Triton'
  }
  if (value === 'compiled-fused' && !caps.compiledFused) {
    return !caps.triton ? '当前运行库未安装 Triton' : '需要 Ampere（SM80）及以上 NVIDIA 显卡'
  }
  return ''
}

function tierTag(tier: AccelerationTier): string {
  if (tier.value === 'auto') {
    const rec = probe.value?.probe.accelerationCapabilities?.recommended
    if (rec === 'compiled-fused-sage') return '自动 · 极速'
    if (rec === 'compiled-fused') return '自动 · 编译'
    if (rec === 'native') return '自动 · 兼容'
  }
  return tier.tag
}

function accelerationShortLabel(value: AnimaAcceleration): string {
  switch (value) {
    case 'auto': return '自动优选'
    case 'compiled-fused-sage': return '极速 · LoRA融合'
    case 'compiled-fused': return '编译 · LoRA融合'
    case 'compiled-sage': return '编译 + Sage'
    case 'sage': return 'SageAttention'
    default: return '标准兼容'
  }
}

const activeAccelerationBadge = computed(() => {
  const active = snapshot.value?.active.acceleration
  if (!active) return ''
  if (active === 'auto') {
    const resolved = probe.value?.probe.acceleration
    if (resolved && resolved !== 'auto') return `自动 · ${accelerationShortLabel(resolved)}`
  }
  return accelerationShortLabel(active)
})

const animaMemorySegments = [
  { value: 'auto', label: '自动' },
  { value: 'resident', label: '常驻' },
  { value: 'offload', label: '分阶段' },
] as const
const adapterMemorySegments = [
  { value: 'offload', label: '分阶段' },
  { value: 'resident', label: '常驻' },
] as const

const deviceLabel = computed(() => {
  const value = probe.value?.probe
  const backend = value?.backend ?? (value?.cudaAvailable ? 'cuda' : undefined)
  if (!backend) return '未检测到可用显卡'
  const label = { cuda: 'CUDA', rocm: 'ROCm', xpu: 'XPU' }[backend]
  return `${label} · ${value?.deviceName || '未知设备'}`
})

const engineLabel = (engine: string) => engine === 'native' ? '本机原生' : engine === 'remote' ? '远程原生' : 'ComfyUI'

const engineSummaryMeta = computed(() => {
  const active = snapshot.value?.active
  if (!active) return ''
  const parts = [engineLabel(active.engine)]
  if (active.remoteServe) parts.push('远程共享开')
  return parts.join(' · ')
})

const resourceSummaryMeta = computed(() => {
  if (discovery.value) {
    return discovery.value.missing.length
      ? `${discovery.value.modelCount} 底模 · 尚缺 ${discovery.value.missing.length} 项`
      : `${discovery.value.modelCount} 底模 · ${discovery.value.loraCount} LoRA`
  }
  return ''
})

const diagnosticsSummaryMeta = computed(() => {
  if (probe.value) return probe.value.probe.deviceName || deviceLabel.value
  if (diagnostics.value?.configuration === 'invalid') return '配置待检查'
  return ''
})

const pathGroups = [
  { title: '模型目录', fields: [
    { key: 'modelsRoot', id: 'inference-modelsRoot', label: '模型根目录' },
    { key: 'lorasRoot', id: 'inference-lorasRoot', label: 'LoRA 目录' },
  ] },
  { title: '推理环境', fields: [
    { key: 'python', id: 'inference-python', label: 'Anima Python' },
    { key: 'adapterPython', id: 'inference-adapter-python', label: '适配器 Python（MOSS / Krea / Qwen / 视频）' },
    { key: 'worker', id: 'inference-worker', label: '推理 Worker' },
  ] },
] as const

onMounted(async () => { await refresh(); emit('ready') })
</script>

<style scoped>
.inference-settings { color: var(--text-primary); container-type: inline-size; }
.inference-heading { display: flex; align-items: center; justify-content: space-between; flex-wrap: wrap; gap: var(--s-3); padding-bottom: var(--s-4); border-bottom: 1px solid var(--border-soft); }
.inference-heading h2 { margin: 0; font-size: var(--fs-title-sm); }
.inference-status-strip { display: flex; flex-wrap: wrap; align-items: center; gap: var(--s-2); }
.inference-chip {
  display: inline-flex; align-items: center; gap: var(--s-1);
  padding: var(--s-1) var(--s-2); border-radius: var(--r-pill);
  border: 1px solid var(--border-soft); background: var(--bg-elevated);
  color: var(--text-secondary); font-size: var(--fs-label-xs); font-weight: 500;
  font-variant-numeric: tabular-nums;
}
.inference-chip--accent { color: var(--text-primary); border-color: var(--border-strong); }
.inference-muted { color: var(--text-secondary); margin: var(--s-3) 0 0; }
.inference-banner {
  display: flex; align-items: center; gap: var(--s-2);
  margin: var(--s-3) 0 0; padding: var(--s-3);
  border: 1px solid var(--border-soft); border-radius: var(--r-md);
  background: var(--bg-elevated); color: var(--text-secondary); font-size: var(--fs-label-sm);
}
.inference-banner--error { color: var(--text-primary); border-color: var(--border-strong); }
.inference-recovery { flex-wrap: wrap; }
.inference-recovery span { flex: 1 1 14rem; overflow-wrap: anywhere; }

.inference-perf-card {
  display: grid; gap: var(--s-4);
  margin-block-start: var(--s-4); padding: var(--s-4);
  border: 1px solid var(--border-soft); border-radius: var(--r-md);
  background: var(--bg-elevated);
}
.inference-card-head { display: flex; align-items: center; justify-content: space-between; gap: var(--s-2); }
.inference-card-head h3 { margin: 0; font-size: var(--fs-label); font-weight: 600; color: var(--text-primary); }
.inference-core .inference-card-head { flex-wrap: wrap; }
.inference-core-note { margin: 0; color: var(--text-secondary); font-size: var(--fs-label-sm); }
.inference-group > .inference-core-note { margin-block-start: var(--s-2); }
.inference-acceleration { border-top: 1px solid var(--border-soft); padding-block-start: var(--s-1); }
.inference-acceleration > summary { cursor: pointer; color: var(--text-secondary); }
.inference-acceleration > fieldset { margin-block-start: var(--s-2); }
.inference-settings .inference-acceleration::details-content { transition: none; }

.inference-group { margin: 0; padding: 0; border: 0; display: grid; gap: var(--s-2); min-inline-size: 0; }
.inference-legend { padding: 0; font-size: var(--fs-label-xs); font-weight: 600; color: var(--text-secondary); }

.inference-settings .inference-accel-grid.studio-segments[role] {
  display: grid;
  grid-template-columns: repeat(4, minmax(0, 1fr));
}
.inference-accel-grid :deep(.studio-tooltip-anchor[data-anchor]) {
  display: flex;
  align-items: stretch;
  width: 100%;
}
.inference-settings .inference-accel-grid.studio-segments[role] button.inference-tier-btn {
  flex-direction: column;
  gap: 2px;
  padding: var(--s-2);
  min-height: var(--s-7);
  width: 100%;
}
.inference-tier-name { font-size: var(--fs-label-sm); font-weight: 600; line-height: var(--lh-tight); }
.inference-tier-tag { font-size: var(--fs-label-xs); font-weight: 400; color: var(--text-secondary); line-height: var(--lh-tight); font-variant-numeric: tabular-nums; }
.inference-tier-btn[aria-checked='true'] .inference-tier-tag { color: var(--text-primary); }
.inference-tier-btn:disabled .inference-tier-name,
.inference-tier-btn:disabled .inference-tier-tag { color: var(--text-disabled); }

.inference-legacy-row {
  display: flex; align-items: center; justify-content: space-between; flex-wrap: wrap; gap: var(--s-2);
  padding: var(--s-2) var(--s-3); border-radius: var(--r-sm);
  background: var(--bg-surface); border: 1px solid var(--border-soft);
  font-size: var(--fs-label-xs); color: var(--text-secondary);
}
.inference-legacy-row code { font-family: var(--font-mono); color: var(--text-primary); }

.inference-memory-grid { display: grid; grid-template-columns: repeat(2, minmax(0, 1fr)); gap: var(--s-4); }
.inference-probe-strip { display: flex; flex-wrap: wrap; gap: var(--s-2); padding-top: var(--s-2); border-top: 1px solid var(--border-soft); }
.inference-inline-error { margin: 0; color: var(--text-primary); font-size: var(--fs-label-xs); }

.inference-commit-bar {
  display: flex; align-items: center; justify-content: space-between; flex-wrap: wrap; gap: var(--s-3);
  margin-block-start: var(--s-3); padding: var(--s-3) var(--s-4);
  border: 1px solid var(--border-strong); border-radius: var(--r-md);
  background: var(--bg-elevated);
}
.inference-commit-copy { display: grid; gap: 2px; font-size: var(--fs-label-sm); color: var(--text-primary); }
.inference-override-note { font-size: var(--fs-label-xs); color: var(--text-secondary); }
.inference-inline-actions { display: flex; flex-wrap: wrap; align-items: center; gap: var(--s-2); }

.inference-connection { margin-block-start: var(--s-3); padding: var(--s-3); border: 1px solid var(--border-soft); border-radius: var(--r-md); background: var(--bg-elevated); }
.inference-connection p { margin: 0; color: var(--text-secondary); }
.inference-connection p + .inference-actions { margin-block-start: var(--s-2); }
.inference-address { display: grid; gap: var(--s-1); min-inline-size: 0; }
.inference-kicker { font-size: var(--fs-label-xs); color: var(--text-secondary); }
.inference-address code { color: var(--text-primary); font-family: var(--font-mono); overflow-wrap: anywhere; }

.inference-drawer { margin-block-start: var(--s-3); border-top: 1px solid var(--border-soft); padding-block-start: var(--s-1); }
.inference-summary-meta {
  margin-inline-start: auto;
  font-size: var(--fs-label-xs); font-weight: 400; color: var(--text-secondary);
  font-variant-numeric: tabular-nums;
  overflow: hidden; text-overflow: ellipsis; white-space: nowrap;
}
.inference-summary-meta + :deep(.studio-disclosure-chevron) { margin-inline-start: 0; }
.inference-resource-drawer[open] .inference-summary-meta { display: none; }
.inference-resource-drawer[open] .inference-summary-meta + :deep(.studio-disclosure-chevron) { margin-inline-start: auto; }
.inference-drawer-body { display: grid; gap: var(--s-4); padding-block: var(--s-2) var(--s-3); }
.inference-form { display: grid; grid-template-columns: repeat(2, minmax(0, 1fr)); gap: var(--s-4); padding-block: var(--s-2) var(--s-3); }
.inference-field { display: grid; align-content: start; gap: var(--s-2); min-inline-size: 0; }
.inference-field label { display: flex; align-items: center; justify-content: space-between; gap: var(--s-2); color: var(--text-primary); font-size: var(--fs-label-sm); }
.inference-field input { width: 100%; min-inline-size: 0; }
.inference-dot { font-size: var(--fs-label-xs); color: var(--text-secondary); }
.inference-dot[data-ok='true'] { color: var(--success-text); }
.inference-paths, .inference-actions { grid-column: 1 / -1; }
.inference-actions { display: flex; flex-wrap: wrap; align-items: center; justify-content: space-between; gap: var(--s-2); }
.inference-remote-toggle { display: flex; align-items: center; gap: var(--s-2); color: var(--text-primary); font-size: var(--fs-label-sm); }
.inference-key-row { display: flex; align-items: center; gap: var(--s-2); min-inline-size: 0; }
.inference-key-row input { flex: 1 1 auto; }

.inference-scan, .inference-scan-copy, .inference-python-row { display: flex; align-items: center; flex-wrap: wrap; gap: var(--s-2); }
.inference-scan, .inference-python-row { justify-content: space-between; }
.inference-scan { padding: var(--s-2) var(--s-3); border: 1px solid var(--border-soft); border-radius: var(--r-md); background: var(--bg-elevated); }
.inference-scan h4 { margin: 0 var(--s-1) 0 0; font-size: var(--fs-label-sm); }
.inference-scan > .inference-missing { flex-basis: 100%; }
.inference-missing { margin: 0; font-size: var(--fs-label-xs); color: var(--text-secondary); }
.inference-path-grid { display: grid; grid-template-columns: repeat(2, minmax(0, 1fr)); gap: var(--s-3); }
.inference-path-card { display: grid; align-content: start; gap: var(--s-3); min-inline-size: 0; margin: 0; padding: var(--s-2) var(--s-4) var(--s-4); border: 1px solid var(--border-soft); border-radius: var(--r-md); background: var(--bg-base); }
.inference-path-card legend { padding-inline: var(--s-1); font-size: var(--fs-label-sm); font-weight: 600; }
.inference-path-card .inference-dot { flex-shrink: 0; }
.inference-path-card .inference-dot[data-ok='false'] { color: var(--warning-text); }
.inference-path-save { grid-column: 1 / -1; justify-self: end; }
.inference-python-reuse { border-block-start: 1px solid var(--border-soft); }
.inference-python-reuse > :deep(summary) { color: var(--text-secondary); font-size: var(--fs-label-sm); }
.inference-python-list { display: grid; gap: var(--s-2); padding-block: var(--s-2); }
.inference-python-row { padding: var(--s-2) var(--s-3); border: 1px solid var(--border-soft); border-radius: var(--r-sm); background: var(--bg-base); }
.inference-python-row > .inference-address { flex: 1 1 18rem; font-size: var(--fs-label-sm); }
.inference-python-row code { color: var(--text-secondary); font-size: var(--fs-label-xs); }

.inference-deps-grid { display: grid; grid-template-columns: repeat(auto-fill, minmax(11rem, 1fr)); gap: var(--s-2); }
.inference-runners-drawer { margin-block-start: var(--s-2); border-top: 1px solid var(--border-soft); padding-block-start: var(--s-1); }
.inference-runners-list { display: grid; gap: var(--s-2); padding-block: var(--s-2) var(--s-1); }
.inference-runner-row {
  display: flex; align-items: center; justify-content: space-between; flex-wrap: wrap; gap: var(--s-2);
  padding: var(--s-2) var(--s-3); border: 1px solid var(--border-soft); border-radius: var(--r-sm);
  background: var(--bg-surface);
}
.inference-runner-copy { display: grid; gap: 2px; min-inline-size: 0; flex: 1 1 14rem; }
.inference-runner-copy strong { font-size: var(--fs-label-sm); color: var(--text-primary); }
.inference-runner-copy small { font-size: var(--fs-label-xs); color: var(--text-secondary); }
.inference-dep-item {
  display: flex; align-items: center; justify-content: space-between; gap: var(--s-2);
  padding: var(--s-1) var(--s-2); border-radius: var(--r-sm);
  border: 1px solid var(--border-soft); background: var(--bg-elevated);
  font-size: var(--fs-label-xs); min-inline-size: 0;
}
.inference-dep-name { color: var(--text-secondary); overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.inference-dep-ver { font-family: var(--font-mono); color: var(--text-primary); flex-shrink: 0; font-variant-numeric: tabular-nums; }

summary { cursor: pointer; min-height: var(--control-height); align-content: center; color: var(--text-primary); }
.inference-settings .btn { flex-shrink: 0; white-space: nowrap; }

@container (max-width: 640px) {
  .inference-settings .inference-accel-grid.studio-segments[role] { grid-template-columns: repeat(2, minmax(0, 1fr)); }
  .inference-memory-grid, .inference-form, .inference-path-grid { grid-template-columns: minmax(0, 1fr); }
}
</style>
