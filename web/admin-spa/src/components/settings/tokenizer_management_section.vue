<template>
  <section
    class="tokenizer-panel flex min-w-0 flex-col gap-3 text-sm"
    :class="{ 'tokenizer-panel--table': tab === 'resources' || tab === 'embedded' }"
  >
    <div class="tokenizer-top-bar">
      <SegmentedTabs v-model="tab" :tabs="tabs" variant="underline">
        <template #extra>
          <div class="tokenizer-header-actions">
            <span class="tokenizer-switch-label">词表计数</span>
            <AppSwitch
              v-model="settings.enabled"
              aria-label="启用词表计数"
              :disabled="!settingsLoaded || saving"
              size="sm"
            />
            <span v-if="dirty" class="tokenizer-pill tokenizer-pill--amber">未保存</span>
            <button
              class="btn btn-primary"
              :disabled="saving || !settingsLoaded || !dirty"
              type="button"
              @click="saveSettings"
            >
              {{ saving ? '保存中…' : '保存设置' }}
            </button>
            <button
              class="btn btn-secondary"
              :disabled="loading"
              type="button"
              @click="refreshInventory"
            >
              <i class="i-lucide-refresh-cw" />刷新
            </button>
          </div>
        </template>
      </SegmentedTabs>
    </div>

    <div v-if="error" class="tokenizer-alert" role="alert">
      <i class="i-lucide-circle-alert" />
      <span>{{ error }}</span>
    </div>

    <div
      v-if="latestTask"
      aria-live="polite"
      class="tokenizer-task-strip"
      :class="`task-${latestTask.state}`"
    >
      <div class="tokenizer-task-main">
        <span class="tokenizer-pill" :class="taskStateTone(latestTask.state)">
          {{ taskStates[latestTask.state] ?? latestTask.state }}
        </span>
        <strong class="tokenizer-task-op">
          {{ operationNames[latestTask.operation] ?? latestTask.operation }}
        </strong>
        <span class="tokenizer-task-meta">
          <template v-if="latestTask.filesTotal">
            文件 {{ latestTask.filesCompleted ?? 0 }} / {{ latestTask.filesTotal }}
          </template>
          <template v-else>{{ latestTask.completed }} / {{ latestTask.total }}</template>
        </span>
        <span v-if="latestTask.activeDownloads" class="tokenizer-task-meta">
          {{ latestTask.activeDownloads }} 个并行下载中
        </span>
        <span v-else-if="taskResultSummary(latestTask)" class="tokenizer-task-meta">
          {{ taskResultSummary(latestTask) }}
        </span>
      </div>
      <div class="tokenizer-task-actions">
        <button
          v-if="taskBusy"
          class="tokenizer-link tokenizer-link--danger"
          type="button"
          @click="cancelTask(latestTask.id)"
        >
          取消任务
        </button>
        <button class="tokenizer-link" type="button" @click="tab = 'tasks'">查看记录</button>
      </div>
      <progress
        v-if="taskBusy"
        :max="latestTask.filesTotal || latestTask.total || 1"
        :value="latestTask.filesCompleted ?? latestTask.completed"
      />
      <p
        v-if="['failed', 'interrupted', 'cancelled'].includes(latestTask.state)"
        class="tokenizer-task-error"
      >
        {{ latestTask.message }}
      </p>
    </div>

    <template v-if="tab === 'resources'">
      <div class="tokenizer-toolbar">
        <div class="tokenizer-filters">
          <input
            v-model="keyword"
            aria-label="搜索词表"
            class="form-input tokenizer-search"
            placeholder="搜索词表、系列或模型"
            type="search"
          />
          <CustomDropdown
            v-model="family"
            class="tokenizer-family"
            :options="[
              { value: '', label: '全部系列' },
              ...families.map((value) => ({ value, label: value }))
            ]"
          />
          <span class="tokenizer-count">
            {{ visibleResources.length }} 项
            <template v-if="pendingApplyCount > 0"> · {{ pendingApplyCount }} 项待应用</template>
            <template v-if="updatableIds.length > 0">
              · {{ updatableIds.length }} 项可更新
            </template>
          </span>
        </div>

        <div class="tokenizer-batch">
          <button
            class="btn btn-secondary"
            :disabled="!catalog.resources.length || taskStarting || taskBusy"
            title="向 GitHub / HuggingFace 查询全部词表最新修订"
            type="button"
            @click="checkAllUpdates"
          >
            <i class="i-lucide-search" />检查更新
          </button>
          <button
            v-if="updatableLocalIds.length > 0"
            class="btn btn-primary"
            :disabled="taskStarting || taskBusy"
            title="一键更新并应用全部有新版本的本地词表"
            type="button"
            @click="startTask('update-and-apply', updatableLocalIds)"
          >
            更新并应用 ({{ updatableLocalIds.length }})
          </button>
          <button
            v-else-if="pendingApplyIds.length > 0"
            class="btn btn-primary"
            :disabled="taskStarting || taskBusy"
            title="验证并应用全部已下载但尚未生效的本地词表"
            type="button"
            @click="startTask('apply', pendingApplyIds)"
          >
            应用待生效 ({{ pendingApplyIds.length }})
          </button>
          <span class="tokenizer-batch-divider" />
          <span class="tokenizer-selected-count">已选 {{ selected.length }}</span>
          <CustomDropdown
            v-model="selectedOperation"
            class="tokenizer-operation"
            :options="operations"
          />
          <button
            class="btn btn-secondary"
            :disabled="!selected.length || taskStarting || taskBusy"
            type="button"
            @click="startTask(selectedOperation)"
          >
            执行
          </button>
        </div>
      </div>

      <VirtualTable
        class="tokenizer-table-wrap"
        fill-height
        mobile-fill
        :row-key="(row) => row.id"
        :rows="visibleResources"
      >
        <table class="tokenizer-table">
          <thead>
            <tr>
              <th class="tokenizer-check">
                <label class="virtual-table-check">
                  <input
                    aria-label="选择当前筛选的全部词表"
                    :checked="
                      visibleResources.length > 0 &&
                      visibleResources.every((row) => selected.includes(row.id))
                    "
                    type="checkbox"
                    @change="toggleAll($event.target.checked)"
                  />
                </label>
              </th>
              <th>
                <button
                  class="tokenizer-sort-btn"
                  type="button"
                  @click="resourceAscending = !resourceAscending"
                >
                  词表 {{ resourceAscending ? '↑' : '↓' }}
                </button>
              </th>
              <th>版本</th>
              <th>状态</th>
              <th>启用</th>
              <th>操作</th>
            </tr>
          </thead>
          <VirtualTableRows v-slot="{ row: row }">
            <tr :key="row.id">
              <td class="tokenizer-check">
                <label class="virtual-table-check">
                  <input
                    v-model="selected"
                    :aria-label="`选择 ${row.id}`"
                    type="checkbox"
                    :value="row.id"
                  />
                </label>
              </td>
              <td>
                <button
                  class="tokenizer-resource-name"
                  title="查看词表详情与校验文件"
                  type="button"
                  @click="detail = row"
                >
                  <span class="tokenizer-resource-top">
                    <strong>{{ row.family }}</strong>
                    <span class="tokenizer-resource-id">{{ row.id }}</span>
                  </span>
                </button>
              </td>
              <td>
                <div class="tokenizer-version-cell">
                  <button
                    v-if="row.currentRevision"
                    class="tokenizer-rev-btn"
                    :title="`复制完整版本 ${row.currentRevision}`"
                    type="button"
                    @click="copyText(row.currentRevision)"
                  >
                    {{ row.currentRevision.slice(0, 9) }}
                  </button>
                  <span v-else class="tokenizer-muted">—</span>
                  <span
                    v-if="availableNewRevision(row)"
                    class="tokenizer-pill tokenizer-pill--blue"
                    :title="`可更新至 ${availableNewRevision(row)}`"
                  >
                    有新版本
                  </span>
                </div>
              </td>
              <td>
                <div class="tokenizer-status-cell">
                  <span class="tokenizer-pill" :class="rowStatusBadge(row).tone">
                    {{ rowStatusBadge(row).label }}
                  </span>
                </div>
              </td>
              <td>
                <AppSwitch
                  v-if="row.engine === 'local'"
                  :aria-label="`启用 ${row.id}`"
                  :disabled="!settingsLoaded || saving"
                  :model-value="resourceEnabled(row)"
                  size="sm"
                  @update:model-value="toggleResource(row, $event)"
                />
                <span v-else class="tokenizer-muted">
                  {{ row.format === 'xai-tok-json' ? '暂不支持' : '参考' }}
                </span>
              </td>
              <td>
                <div class="tokenizer-row-actions">
                  <template v-if="row.engine === 'local'">
                    <button
                      v-if="needsApply(row)"
                      class="tokenizer-link tokenizer-link--strong"
                      :disabled="taskStarting || taskBusy"
                      type="button"
                      @click="startTask('apply', [row.id])"
                    >
                      应用
                    </button>
                    <button
                      class="tokenizer-link"
                      :class="{ 'tokenizer-link--strong': !needsApply(row) }"
                      :disabled="taskStarting || taskBusy"
                      type="button"
                      @click="startTask('update-and-apply', [row.id])"
                    >
                      {{ row.status === 'missing' ? '下载并应用' : '更新并应用' }}
                    </button>
                  </template>
                  <template v-else>
                    <button
                      class="tokenizer-link"
                      :disabled="taskStarting || taskBusy"
                      type="button"
                      @click="startTask(row.status === 'available' ? 'update' : 'download', [row.id])"
                    >
                      {{ row.status === 'available' ? '更新' : '下载' }}
                    </button>
                  </template>
                  <button
                    class="tokenizer-link tokenizer-link--muted"
                    type="button"
                    @click="detail = row"
                  >
                    详情
                  </button>
                </div>
              </td>
            </tr>
          </VirtualTableRows>
          <tbody v-if="!visibleResources.length">
            <tr>
              <td class="tokenizer-empty" colspan="6">
                {{ loading ? '加载中…' : '没有匹配的词表' }}
              </td>
            </tr>
          </tbody>
        </table>
      </VirtualTable>
    </template>

    <template v-else-if="tab === 'embedded'">
      <VirtualTable
        class="tokenizer-table-wrap"
        fill-height
        mobile-fill
        :row-key="(row) => row.id"
        :rows="catalog.embedded"
      >
        <table class="tokenizer-table">
          <thead>
            <tr>
              <th>内置词表</th>
              <th>精度</th>
              <th>版本</th>
              <th>大小</th>
              <th>启用</th>
              <th>操作</th>
            </tr>
          </thead>
          <VirtualTableRows v-slot="{ row: row }">
            <tr :key="row.id">
              <td>
                <span class="font-medium">{{ row.name }}</span>
              </td>
              <td>
                <span class="tokenizer-pill tokenizer-pill--neutral">
                  {{ precisions[row.precision] ?? row.precision }}
                </span>
              </td>
              <td>
                <span class="font-mono text-xs">{{ row.version }}</span>
              </td>
              <td>{{ formatBytes(row.sizeBytes) }}</td>
              <td>
                <AppSwitch
                  :aria-label="`启用 ${row.name}`"
                  :disabled="!settingsLoaded || saving"
                  :model-value="!settings.disabledTokenizers.includes(row.tokenizerId)"
                  size="sm"
                  @update:model-value="toggleTokenizer(row.tokenizerId, $event)"
                />
              </td>
              <td>
                <button class="tokenizer-link" type="button" @click="detail = row">详情</button>
              </td>
            </tr>
          </VirtualTableRows>
        </table>
      </VirtualTable>
    </template>

    <template v-else-if="tab === 'rules'">
      <div class="tokenizer-section-bar">
        <p class="tokenizer-section-desc">
          入口指定优先；全局规则按映射依据（已核实优先）和优先级降序匹配。
        </p>
        <button class="btn btn-secondary" type="button" @click="addRule">
          <i class="i-lucide-plus" />添加规则
        </button>
      </div>

      <div v-if="settings.rules.length" class="tokenizer-card-list">
        <article v-for="(rule, index) in settings.rules" :key="rule.id" class="tokenizer-card">
          <div class="tokenizer-rule-grid">
            <label class="tokenizer-field tokenizer-field--wide">
              <span class="tokenizer-field-label">适用型号</span>
              <textarea
                v-model="rule.modelsText"
                class="form-input w-full"
                placeholder="每行一个完整型号或末尾 * 前缀"
                rows="2"
              />
            </label>
            <div class="tokenizer-field">
              <span class="tokenizer-field-label">使用词表</span>
              <CustomDropdown v-model="rule.tokenizer" :options="catalog.tokenizers" />
            </div>
            <div class="tokenizer-field">
              <span class="tokenizer-field-label">映射依据</span>
              <CustomDropdown
                v-model="rule.match"
                :options="[
                  { value: 'approximate', label: '近似参考' },
                  { value: 'verified', label: '已核实映射（管理员确认）' }
                ]"
              />
            </div>
            <label class="tokenizer-field tokenizer-field--narrow">
              <span class="tokenizer-field-label">优先级</span>
              <input v-model.number="rule.priority" class="form-input w-full" step="1" type="number" />
            </label>
          </div>
          <div class="tokenizer-card-footer">
            <div class="tokenizer-switch-inline">
              <AppSwitch
                v-model="rule.enabled"
                :aria-label="`启用规则 ${index + 1}`"
                size="sm"
              />
              <span>{{ rule.enabled ? '已启用' : '已停用' }}</span>
            </div>
            <button
              class="tokenizer-link tokenizer-link--danger"
              type="button"
              @click="settings.rules.splice(index, 1)"
            >
              删除规则
            </button>
          </div>
        </article>
      </div>
      <div v-else class="tokenizer-empty-card">
        <p>暂无自定义规则，当前按内置与已应用词表自动匹配。</p>
      </div>
    </template>

    <template v-else-if="tab === 'diagnostics'">
      <div class="tokenizer-card">
        <div class="tokenizer-section-bar">
          <p class="tokenizer-section-desc">
            调用本地词表引擎试算可见文本 Token，不请求上游且不产生费用。
          </p>
          <button
            class="btn btn-primary"
            :disabled="counting || !diagnostic.model"
            type="button"
            @click="countText"
          >
            {{ counting ? '计数中…' : '运行计数' }}
          </button>
        </div>

        <div class="tokenizer-diag-grid">
          <label class="tokenizer-field">
            <span class="tokenizer-field-label">实际模型</span>
            <input
              v-model="diagnostic.model"
              class="form-input w-full"
              list="tokenizer-known-models"
              placeholder="输入或选择模型名，如 claude-opus-4-7"
            />
            <datalist id="tokenizer-known-models">
              <option v-for="model in catalog.models" :key="model" :value="model" />
            </datalist>
          </label>
          <div class="tokenizer-field">
            <span class="tokenizer-field-label">本次词表</span>
            <CustomDropdown
              v-model="diagnostic.tokenizer"
              :options="[{ value: '', label: '按全局规则自动选择' }, ...catalog.tokenizers]"
            />
          </div>
        </div>

        <label class="tokenizer-field">
          <span class="tokenizer-field-label">待计数文本</span>
          <textarea
            v-model="diagnostic.text"
            class="form-input w-full"
            placeholder="输入要计数的可见文本，最多 2 MiB"
            rows="5"
          />
        </label>
      </div>

      <div v-if="countResult" class="tokenizer-card">
        <div class="tokenizer-kpi-grid">
          <div class="tokenizer-kpi">
            <span class="tokenizer-kpi-label">内容 Token</span>
            <strong class="tokenizer-kpi-value">{{ countResult.contentTokens }}</strong>
          </div>
          <div class="tokenizer-kpi">
            <span class="tokenizer-kpi-label">使用词表</span>
            <strong class="tokenizer-kpi-text">
              {{ countResult.selection?.tokenizer ?? '未匹配，使用粗估' }}
            </strong>
          </div>
          <div class="tokenizer-kpi">
            <span class="tokenizer-kpi-label">来源 / 精度</span>
            <span class="tokenizer-kpi-text">
              {{ countResult.source }} · {{ precisions[countResult.precision] ?? countResult.precision }}
            </span>
          </div>
          <div class="tokenizer-kpi">
            <span class="tokenizer-kpi-label">耗时</span>
            <strong class="tokenizer-kpi-text">{{ countResult.costMs }} ms</strong>
          </div>
        </div>
        <div class="tokenizer-diag-meta">
          <div>
            <span class="tokenizer-field-label">引擎版本</span>
            <span class="font-mono text-xs">{{ countResult.revision ?? '无' }}</span>
          </div>
          <div>
            <span class="tokenizer-field-label">词表 SHA256</span>
            <button
              v-if="countResult.vocabSha256"
              class="tokenizer-hash-btn"
              title="点击复制 SHA256"
              type="button"
              @click="copyText(countResult.vocabSha256)"
            >
              {{ countResult.vocabSha256 }}
            </button>
            <span v-else class="tokenizer-muted">无</span>
          </div>
          <div v-if="countResult.fallbackReason">
            <span class="tokenizer-field-label">回退原因</span>
            <span class="text-amber-600 dark:text-amber-400">{{ countResult.fallbackReason }}</span>
          </div>
        </div>
      </div>
    </template>

    <template v-else-if="tab === 'tasks'">
      <div class="tokenizer-section-bar">
        <p class="tokenizer-section-desc">
          展示最近词表检查、下载、更新与应用任务；同一时刻仅允许执行一个写任务。
        </p>
        <button class="btn btn-secondary" type="button" @click="loadTasks">
          <i class="i-lucide-refresh-cw" />刷新任务
        </button>
      </div>

      <div v-if="tasks.length" class="tokenizer-card-list">
        <article v-for="task in tasks" :key="task.id" class="tokenizer-card">
          <div class="tokenizer-task-card-head">
            <div class="tokenizer-task-main">
              <span class="tokenizer-pill" :class="taskStateTone(task.state)">
                {{ taskStates[task.state] ?? task.state }}
              </span>
              <strong>{{ operationNames[task.operation] ?? task.operation }}</strong>
              <span class="tokenizer-muted">
                <template v-if="task.filesTotal">
                  文件 {{ task.filesCompleted ?? 0 }} / {{ task.filesTotal }}
                </template>
                <template v-else>{{ task.completed }} / {{ task.total }}</template>
                <template v-if="task.activeDownloads">
                  · {{ task.activeDownloads }} 个下载中
                </template>
              </span>
            </div>
            <span class="tokenizer-time">{{ formatLocalDateTime(task.createdAt) }}</span>
          </div>

          <div class="tokenizer-id-chips">
            <span v-for="id in task.ids" :key="id" class="tokenizer-id-chip">{{ id }}</span>
          </div>

          <p class="tokenizer-task-msg">
            {{ task.message }}
            <template v-if="taskResultSummary(task)"> · {{ taskResultSummary(task) }}</template>
          </p>

          <div
            v-if="['queued', 'running', 'cancelled', 'failed', 'interrupted'].includes(task.state)"
            class="tokenizer-card-footer"
          >
            <span />
            <button
              v-if="['queued', 'running'].includes(task.state)"
              class="tokenizer-link tokenizer-link--danger"
              type="button"
              @click="cancelTask(task.id)"
            >
              取消任务
            </button>
            <button
              v-else
              class="tokenizer-link"
              type="button"
              @click="startTask(task.operation, task.ids)"
            >
              重新执行
            </button>
          </div>
        </article>
      </div>
      <div v-else class="tokenizer-empty-card">
        <p>暂无词表任务记录。</p>
      </div>
    </template>

    <AppDialog
      :model-value="Boolean(detail)"
      size="lg"
      title="词表型号与文件"
      @update:model-value="detail = null"
    >
      <template v-if="detail">
        <div class="tokenizer-detail-head">
          <div>
            <p class="tokenizer-detail-title">{{ detail.name }}</p>
            <p class="tokenizer-detail-sub">
              {{ detail.family }} · {{ detail.format }}
              <template v-if="detail.precision">
                · {{ precisions[detail.precision] ?? detail.precision }}
              </template>
            </p>
          </div>
          <a
            v-if="detail.sourceUrl"
            class="btn btn-secondary"
            :href="detail.sourceUrl"
            rel="noreferrer"
            target="_blank"
          >
            查看来源
          </a>
        </div>

        <div v-if="detail.currentRevision !== undefined" class="tokenizer-detail-meta">
          <div class="tokenizer-detail-meta-row">
            <span class="tokenizer-field-label">本地已下载版本</span>
            <button
              v-if="detail.currentRevision"
              class="tokenizer-hash-btn"
              title="点击复制完整版本"
              type="button"
              @click="copyText(detail.currentRevision)"
            >
              {{ detail.currentRevision }}
            </button>
            <span v-else class="tokenizer-muted">尚未下载</span>
          </div>
          <div v-if="detail.engine === 'local'" class="tokenizer-detail-meta-row">
            <span class="tokenizer-field-label">当前已应用版本</span>
            <button
              v-if="detail.appliedRevision"
              class="tokenizer-hash-btn"
              title="点击复制完整版本"
              type="button"
              @click="copyText(detail.appliedRevision)"
            >
              {{ detail.appliedRevision }}
            </button>
            <span v-else class="tokenizer-muted">尚未应用</span>
          </div>
          <div v-if="detail.recommendedRevision" class="tokenizer-detail-meta-row">
            <span class="tokenizer-field-label">仓库推荐基线</span>
            <button
              class="tokenizer-hash-btn"
              title="点击复制完整版本"
              type="button"
              @click="copyText(detail.recommendedRevision)"
            >
              {{ detail.recommendedRevision }}
            </button>
          </div>
          <div v-if="latestRevision(detail.id)" class="tokenizer-detail-meta-row">
            <span class="tokenizer-field-label">上游最新检查</span>
            <button
              class="tokenizer-hash-btn"
              title="点击复制完整版本"
              type="button"
              @click="copyText(latestRevision(detail.id))"
            >
              {{ latestRevision(detail.id) }}
            </button>
          </div>
        </div>

        <div v-if="detail.currentRevision !== undefined" class="tokenizer-detail-actions">
          <button
            v-if="detail.engine === 'local'"
            class="btn btn-primary"
            :disabled="taskStarting || taskBusy"
            type="button"
            @click="startTask('update-and-apply', [detail.id])"
          >
            更新并应用
          </button>
          <button
            v-if="detail.engine === 'local' && detail.status === 'available'"
            class="btn btn-secondary"
            :disabled="taskStarting || taskBusy"
            type="button"
            @click="startTask('apply', [detail.id])"
          >
            仅应用本地文件
          </button>
          <button
            class="btn btn-secondary"
            :disabled="taskStarting || taskBusy"
            type="button"
            @click="startTask('update', [detail.id])"
          >
            仅更新文件
          </button>
          <button
            class="btn btn-secondary"
            :disabled="taskStarting || taskBusy"
            type="button"
            @click="startTask('verify', [detail.id])"
          >
            本地校验
          </button>
        </div>

        <div v-for="coverage in detail.modelCoverage ?? []" :key="coverage.family" class="tokenizer-detail-block">
          <p class="font-medium">{{ coverage.family }} · {{ coverage.versionRule }}</p>
          <p class="mt-1 break-words tokenizer-muted">{{ coverage.models.join('、') }}</p>
          <p class="mt-1 tokenizer-muted">{{ coverage.notes }}</p>
        </div>

        <div v-if="detail.sha256 || detail.countVocabularySha256" class="tokenizer-detail-block">
          <button
            v-if="detail.sha256"
            class="tokenizer-hash-btn"
            title="复制 SHA256"
            type="button"
            @click="copyText(detail.sha256)"
          >
            SHA256: {{ detail.sha256 }}
          </button>
          <button
            v-if="detail.countVocabularySha256"
            class="tokenizer-hash-btn mt-1"
            title="复制计数 SHA256"
            type="button"
            @click="copyText(detail.countVocabularySha256)"
          >
            计数 SHA256: {{ detail.countVocabularySha256 }}
          </button>
        </div>

        <p v-if="detail.notes" class="mt-3 tokenizer-muted">{{ detail.notes }}</p>
        <p class="mt-2">
          <span class="tokenizer-muted">适用型号：</span>
          {{ detail.models?.join('、') || '来源或运行库参考，无独立模型映射' }}
        </p>

        <div v-if="detail.files?.length" class="tokenizer-file-list">
          <div v-for="file in detail.files" :key="file.name" class="tokenizer-file-item">
            <div class="tokenizer-file-head">
              <span class="font-medium">{{ file.name }}</span>
              <span class="tokenizer-pill" :class="fileStatusTone(file.status)">
                {{ resourceStatuses[file.status] ?? file.status }}
              </span>
            </div>
            <button
              class="tokenizer-hash-btn mt-1"
              type="button"
              @click="copyText(file.sha256 ?? file.expectedSha256)"
            >
              SHA256: {{ file.sha256 ?? file.expectedSha256 }}
            </button>
            <p v-if="file.message" class="mt-1 tokenizer-muted">{{ file.message }}</p>
          </div>
        </div>
      </template>
    </AppDialog>
  </section>
</template>

<script setup>
import { computed, onBeforeUnmount, onMounted, reactive, ref, watch } from 'vue'
import VirtualTable from '@/components/common/virtual_table.vue'
import VirtualTableRows from '@/components/common/virtual_table_rows.vue'
import SegmentedTabs from '@/components/common/segmented_tabs.vue'
import CustomDropdown from '@/components/common/custom_dropdown.vue'
import AppDialog from '@/components/common/app_dialog.vue'
import AppSwitch from '@/components/common/app_switch.vue'
import {
  getTokenizerCatalogApi,
  getTokenizerSettingsApi,
  saveTokenizerSettingsApi,
  getTokenizerTasksApi,
  startTokenizerTaskApi,
  cancelTokenizerTaskApi,
  countTokenizerTextApi
} from '@/libs/http_apis'
import { isOk } from '@/libs/http_envelope'
import { copyText, showToast } from '@/libs/tools'
import { formatLocalDateTime } from '@/libs/time'

const props = defineProps({ active: { type: Boolean, default: true } })
const tab = ref('resources')
const tabs = [
  { key: 'resources', label: '词表资源' },
  { key: 'embedded', label: '内置词表' },
  { key: 'rules', label: '模型规则' },
  { key: 'diagnostics', label: '计数诊断' },
  { key: 'tasks', label: '任务记录' }
]
const operations = [
  { value: 'update-and-apply', label: '更新并应用所选' },
  { value: 'check-updates', label: '检查来源更新' },
  { value: 'download', label: '下载 / 修复所选' },
  { value: 'update', label: '仅更新所选' },
  { value: 'apply', label: '仅应用所选词表' },
  { value: 'verify', label: '本地校验所选' }
]
const selectedOperation = ref('update-and-apply')
const operationNames = Object.fromEntries(
  operations.map((operation) => [operation.value, operation.label])
)
const resourceStatuses = {
  available: '已下载',
  missing: '待下载',
  failed: '校验失败'
}
const taskStates = {
  queued: '等待执行',
  running: '执行中',
  complete: '已完成',
  failed: '失败',
  cancelled: '已取消',
  interrupted: '执行中断'
}
const precisions = {
  'official-text': '官方文本词表',
  'official-sdk-text': '官方 SDK 文本映射',
  reconstructed: '逆向重建词表',
  approximate: '近似估算',
  reference: '规则参考'
}
const catalog = reactive({ resources: [], embedded: [], tokenizers: [], models: [] })
const settings = reactive({ rules: [], enabled: true, disabledTokenizers: [] })
const settingsLoaded = ref(false)
const originalSettings = ref('')
const dirty = computed(
  () => settingsLoaded.value && JSON.stringify(settings) !== originalSettings.value
)
const keyword = ref('')
const family = ref('')
const resourceAscending = ref(true)
const selected = ref([])
const loading = ref(false)
const saving = ref(false)
const taskStarting = ref(false)
const error = ref('')
const detail = ref(null)
const tasks = ref([])
const latestTask = computed(
  () => tasks.value.find((task) => ['queued', 'running'].includes(task.state)) ?? tasks.value[0]
)
const taskBusy = computed(() =>
  tasks.value.some((task) => ['queued', 'running'].includes(task.state))
)
const diagnostic = reactive({ text: 'hello world', model: '', tokenizer: '' })
const countResult = ref(null)
const counting = ref(false)
let timer = null
let disposed = false
let lastCompletedSignature = null

const families = computed(() =>
  [...new Set(catalog.resources.map((resource) => resource.family))].sort()
)
const visibleResources = computed(() =>
  catalog.resources
    .filter(
      (resource) =>
        (!family.value || resource.family === family.value) &&
        `${resource.id} ${resource.name} ${resource.family} ${resource.models?.join(' ')}`
          .toLowerCase()
          .includes(keyword.value.toLowerCase())
    )
    .sort((left, right) => (resourceAscending.value ? 1 : -1) * left.id.localeCompare(right.id))
)

const formatBytes = (value) =>
  value >= 1048576 ? `${(value / 1048576).toFixed(1)} MiB` : `${Math.ceil(value / 1024)} KiB`

const latestRevision = (id) =>
  tasks.value.flatMap((task) => task.result?.updates ?? []).find((update) => update.id === id)
    ?.latestRevision ?? ''

const availableNewRevision = (row) => {
  const checked = tasks.value
    .flatMap((task) => task.result?.updates ?? [])
    .find((update) => update.id === row.id)
  if (
    row.currentRevision &&
    checked?.currentRevision === row.currentRevision &&
    checked.latestRevision !== row.currentRevision
  ) {
    return checked.latestRevision
  }
  return ''
}

const needsApply = (row) =>
  row.engine === 'local' &&
  row.status === 'available' &&
  row.appliedRevision !== row.currentRevision

const pendingApplyIds = computed(() => catalog.resources.filter(needsApply).map((row) => row.id))
const pendingApplyCount = computed(() => pendingApplyIds.value.length)
const updatableIds = computed(() =>
  catalog.resources.filter((row) => Boolean(availableNewRevision(row))).map((row) => row.id)
)
const updatableLocalIds = computed(() =>
  catalog.resources
    .filter((row) => row.engine === 'local' && Boolean(availableNewRevision(row)))
    .map((row) => row.id)
)

const rowStatusBadge = (row) => {
  if (row.status === 'failed') return { label: '校验失败', tone: 'tokenizer-pill--red' }
  if (row.status === 'missing') return { label: '待下载', tone: 'tokenizer-pill--neutral' }
  if (row.engine !== 'local') return { label: '已下载', tone: 'tokenizer-pill--neutral' }
  if (row.appliedRevision && row.appliedRevision === row.currentRevision) {
    return { label: '已应用', tone: 'tokenizer-pill--green' }
  }
  if (row.appliedRevision) {
    return { label: '待应用新版', tone: 'tokenizer-pill--amber' }
  }
  return { label: '待应用', tone: 'tokenizer-pill--amber' }
}

const fileStatusTone = (status) => {
  if (status === 'available') return 'tokenizer-pill--green'
  if (status === 'failed') return 'tokenizer-pill--red'
  return 'tokenizer-pill--neutral'
}

const taskStateTone = (state) => {
  if (state === 'complete') return 'tokenizer-pill--green'
  if (state === 'running' || state === 'queued') return 'tokenizer-pill--blue'
  if (state === 'failed' || state === 'interrupted') return 'tokenizer-pill--red'
  return 'tokenizer-pill--neutral'
}

const taskResultSummary = (task) => {
  if (task.state !== 'complete' || !task.result) return ''
  if (Array.isArray(task.result.applied)) {
    const installedCount = task.result.installed?.length ?? 0
    const appliedCount = task.result.applied.length
    const skippedCount = task.result.skippedApply?.length ?? 0
    if (installedCount > 0) {
      return skippedCount > 0
        ? `已更新 ${installedCount} 项、应用 ${appliedCount} 项（${skippedCount} 项仅下载）`
        : `已更新并应用 ${appliedCount} 项`
    }
    return `已应用 ${appliedCount} 项`
  }
  if (Array.isArray(task.result.updates)) {
    const changed = task.result.updates.filter((item) => {
      const row = catalog.resources.find((resource) => resource.id === item.id)
      return row?.currentRevision && item.latestRevision !== row.currentRevision
    }).length
    return changed > 0 ? `发现 ${changed} 项有新版本` : '全部已是最新修订'
  }
  if (Array.isArray(task.result.installed)) {
    return `已下载 ${task.result.installed.length} 项`
  }
  if (Array.isArray(task.result.verified)) {
    return `校验通过 ${task.result.verified.length} 项`
  }
  return ''
}

const requireOk = (response) => {
  if (!isOk(response)) throw new Error(response.msg)
  return response.data
}

const refreshInventory = async () => {
  loading.value = true
  error.value = ''
  try {
    Object.assign(catalog, requireOk(await getTokenizerCatalogApi()))
    selected.value = selected.value.filter((id) =>
      catalog.resources.some((resource) => resource.id === id)
    )
  } catch (cause) {
    error.value = cause.message
  } finally {
    loading.value = false
  }
}

const schedulePoll = () => {
  clearTimeout(timer)
  if (
    !disposed &&
    props.active &&
    tasks.value.some((task) => ['queued', 'running'].includes(task.state))
  ) {
    timer = setTimeout(loadTasks, 2000)
  }
}

const loadTasks = async () => {
  try {
    tasks.value = requireOk(await getTokenizerTasksApi())
    const completedSignature = tasks.value
      .filter((task) => task.state === 'complete')
      .map((task) => task.id)
      .join(',')
    if (lastCompletedSignature === null) {
      lastCompletedSignature = completedSignature
    } else if (completedSignature !== lastCompletedSignature) {
      lastCompletedSignature = completedSignature
      await refreshInventory()
      const newest = tasks.value.find((task) => task.state === 'complete')
      if (newest) {
        const summary = taskResultSummary(newest)
        showToast(summary ? `${operationNames[newest.operation]}：${summary}` : '词表任务已完成', 'success')
      }
    }
  } catch (cause) {
    error.value = cause.message
  } finally {
    schedulePoll()
  }
}

const startTask = async (operation, ids = selected.value) => {
  if (!ids.length) return
  taskStarting.value = true
  error.value = ''
  try {
    requireOk(await startTokenizerTaskApi({ operation, ids: [...ids] }))
    detail.value = null
    await loadTasks()
  } catch (cause) {
    error.value = cause.message
  } finally {
    taskStarting.value = false
  }
}

const checkAllUpdates = () => {
  const ids = (visibleResources.value.length ? visibleResources.value : catalog.resources).map(
    (resource) => resource.id
  )
  return startTask('check-updates', ids)
}

const cancelTask = async (id) => {
  try {
    requireOk(await cancelTokenizerTaskApi(id))
    await loadTasks()
  } catch (cause) {
    error.value = cause.message
  }
}

const toggleAll = (checked) => {
  const ids = visibleResources.value.map((resource) => resource.id)
  selected.value = checked
    ? [...new Set([...selected.value, ...ids])]
    : selected.value.filter((id) => !ids.includes(id))
}

const addRule = () =>
  settings.rules.push({
    id: crypto.randomUUID(),
    models: [],
    modelsText: '',
    tokenizer: 'openai_o200k_base',
    match: 'approximate',
    priority: 0,
    enabled: true
  })

const applySettings = (value) => {
  Object.assign(settings, value)
  settings.rules = value.rules.map((rule) => ({ ...rule, modelsText: rule.models.join('\n') }))
  originalSettings.value = JSON.stringify(settings)
}

const resourceTokenizerIds = (row) =>
  ({
    claude_ctok_data: ['claude_ctok'],
    openai_bpe: ['openai_o200k_base', 'openai_cl100k_base']
  })[row.id] ?? [row.id]

const resourceEnabled = (row) =>
  resourceTokenizerIds(row).every((id) => !settings.disabledTokenizers.includes(id))

const toggleTokenizer = (id, enabled) => {
  settings.disabledTokenizers = enabled
    ? settings.disabledTokenizers.filter((value) => value !== id)
    : [...new Set([...settings.disabledTokenizers, id])]
}

const toggleResource = (row, enabled) =>
  resourceTokenizerIds(row).forEach((id) => toggleTokenizer(id, enabled))

const saveSettings = async () => {
  saving.value = true
  error.value = ''
  try {
    const payload = {
      ...settings,
      rules: settings.rules.map((rule) => ({
        ...rule,
        models: rule.modelsText
          .split(/\r?\n/)
          .map((model) => model.trim())
          .filter(Boolean)
      }))
    }
    applySettings(requireOk(await saveTokenizerSettingsApi(payload)))
    showToast('词表设置已保存', 'success')
  } catch (cause) {
    error.value = cause.message
  } finally {
    saving.value = false
  }
}

const countText = async () => {
  counting.value = true
  error.value = ''
  try {
    countResult.value = requireOk(await countTokenizerTextApi(diagnostic))
  } catch (cause) {
    error.value = cause.message
  } finally {
    counting.value = false
  }
}

watch(
  () => props.active,
  (active) => {
    if (active) loadTasks()
    else clearTimeout(timer)
  }
)

onMounted(async () => {
  await Promise.all([
    refreshInventory(),
    loadTasks(),
    (async () => {
      try {
        applySettings(requireOk(await getTokenizerSettingsApi()))
        settingsLoaded.value = true
      } catch (cause) {
        error.value = cause.message
      }
    })()
  ])
})

onBeforeUnmount(() => {
  disposed = true
  clearTimeout(timer)
})
</script>

<style scoped>
.tokenizer-panel {
  max-width: 100%;
}

.tokenizer-header-actions,
.tokenizer-toolbar,
.tokenizer-filters,
.tokenizer-batch,
.tokenizer-row-actions,
.tokenizer-task-main,
.tokenizer-task-actions,
.tokenizer-version-cell,
.tokenizer-status-cell,
.tokenizer-section-bar,
.tokenizer-detail-head,
.tokenizer-detail-actions,
.tokenizer-file-head,
.tokenizer-task-card-head,
.tokenizer-card-footer,
.tokenizer-switch-inline {
  display: flex;
  align-items: center;
  gap: 8px;
}

.tokenizer-header-actions,
.tokenizer-toolbar,
.tokenizer-filters,
.tokenizer-batch,
.tokenizer-task-main,
.tokenizer-section-bar,
.tokenizer-detail-head,
.tokenizer-detail-actions,
.tokenizer-task-card-head {
  flex-wrap: wrap;
}

.tokenizer-header-actions {
  padding-bottom: 4px;
}

.tokenizer-switch-label,
.tokenizer-count,
.tokenizer-selected-count,
.tokenizer-muted,
.tokenizer-section-desc,
.tokenizer-task-meta,
.tokenizer-detail-sub,
.tokenizer-time {
  color: var(--text-secondary);
  font-size: 13px;
}

.tokenizer-header-actions .btn,
.tokenizer-batch .btn,
.tokenizer-section-bar .btn,
.tokenizer-detail-actions .btn,
.tokenizer-detail-head .btn {
  min-height: 30px;
  height: 30px;
  padding: 0 10px;
}

.tokenizer-alert {
  display: flex;
  align-items: center;
  gap: 8px;
  padding: 8px 12px;
  border-radius: 8px;
  border: 1px solid rgba(220, 38, 38, 0.25);
  background: rgba(220, 38, 38, 0.06);
  color: var(--danger-color, #dc2626);
  font-size: 13px;
}

.tokenizer-toolbar {
  justify-content: space-between;
  gap: 8px 12px;
}

.tokenizer-filters {
  min-width: 0;
}

.tokenizer-search {
  width: 220px;
  max-width: 100%;
}

.tokenizer-family {
  width: 138px;
}

.tokenizer-batch {
  margin-left: auto;
}

.tokenizer-batch-divider {
  width: 1px;
  height: 18px;
  background: var(--border-color);
}

.tokenizer-operation {
  width: 162px;
}

.tokenizer-table-wrap {
  overflow: auto;
  border: 1px solid var(--border-color);
  border-radius: 8px;
  background: var(--surface-color, transparent);
}

.tokenizer-table {
  text-align: left;
  font-size: 14px;
}

.tokenizer-table thead {
  position: sticky;
  top: 0;
  z-index: 1;
  background: var(--surface-muted);
}

.tokenizer-table :is(th, td) {
  padding: 7px 10px;
  vertical-align: middle;
}

.tokenizer-table td {
  border-top: 1px solid var(--divider-color, var(--border-color));
}

.tokenizer-table .tokenizer-check {
  width: 36px;
  padding-right: 4px;
}

.tokenizer-check input {
  width: 16px;
  height: 16px;
  vertical-align: middle;
}

.tokenizer-sort-btn {
  font-weight: 600;
  color: inherit;
}

.tokenizer-resource-name {
  text-align: left;
  white-space: nowrap;
}

.tokenizer-resource-top {
  display: flex;
  flex-direction: column;
  gap: 2px;
}

.tokenizer-resource-top strong {
  font-weight: 600;
  color: var(--text-primary);
}

.tokenizer-resource-id {
  font-family: var(--font-code, monospace);
  font-size: 12px;
  color: var(--text-secondary);
}

.tokenizer-rev-btn {
  font-family: var(--font-code, monospace);
  font-size: 13px;
  color: var(--text-primary);
}

.tokenizer-rev-btn:hover {
  color: var(--primary-color, #2563eb);
}

.tokenizer-pill {
  display: inline-flex;
  align-items: center;
  height: 22px;
  padding: 0 8px;
  border-radius: 999px;
  font-size: 12px;
  font-weight: 500;
  line-height: 1;
  white-space: nowrap;
}

.tokenizer-pill--green {
  background: rgba(16, 185, 129, 0.12);
  color: #047857;
}

.tokenizer-pill--amber {
  background: rgba(245, 158, 11, 0.14);
  color: #b45309;
}

.tokenizer-pill--blue {
  background: rgba(59, 130, 246, 0.12);
  color: #1d4ed8;
}

.tokenizer-pill--red {
  background: rgba(239, 68, 68, 0.12);
  color: #dc2626;
}

.tokenizer-pill--neutral {
  background: var(--surface-muted);
  color: var(--text-secondary);
}

html.dark .tokenizer-pill--green {
  background: rgba(16, 185, 129, 0.18);
  color: #34d399;
}

html.dark .tokenizer-pill--amber {
  background: rgba(245, 158, 11, 0.18);
  color: #fbbf24;
}

html.dark .tokenizer-pill--blue {
  background: rgba(59, 130, 246, 0.2);
  color: #60a5fa;
}

html.dark .tokenizer-pill--red {
  background: rgba(239, 68, 68, 0.2);
  color: #f87171;
}

.tokenizer-row-actions {
  flex-wrap: nowrap;
  gap: 10px;
  white-space: nowrap;
}

.tokenizer-link {
  color: #2563eb;
  font-size: 13px;
  white-space: nowrap;
}

.tokenizer-link--strong {
  font-weight: 600;
}

.tokenizer-link--muted {
  color: var(--text-secondary);
}

.tokenizer-link--danger {
  color: var(--danger-color, #dc2626);
}

html.dark .tokenizer-link {
  color: #60a5fa;
}

html.dark .tokenizer-link--muted {
  color: var(--text-secondary);
}

html.dark .tokenizer-link--danger {
  color: #f87171;
}

.tokenizer-table button:disabled {
  opacity: 0.4;
  cursor: not-allowed;
}

.tokenizer-table .tokenizer-empty {
  padding: 28px;
  text-align: center;
  color: var(--text-secondary);
}

.tokenizer-task-strip {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  justify-content: space-between;
  gap: 6px 14px;
  background: var(--surface-muted);
  border: 1px solid var(--border-color);
  border-radius: 8px;
  padding: 8px 12px;
}

.tokenizer-task-op {
  font-weight: 600;
  color: var(--text-primary);
}

.tokenizer-task-strip progress {
  width: 100%;
  height: 4px;
  accent-color: var(--primary-color);
}

.tokenizer-task-error {
  width: 100%;
  margin: 0;
  font-size: 13px;
  color: var(--danger-color, #dc2626);
  word-break: break-word;
}

html.dark .tokenizer-task-error {
  color: #f87171;
}

.tokenizer-section-bar {
  justify-content: space-between;
}

.tokenizer-section-desc {
  margin: 0;
}

.tokenizer-card-list {
  display: flex;
  flex-direction: column;
  gap: 10px;
}

.tokenizer-card {
  display: flex;
  flex-direction: column;
  gap: 12px;
  padding: 14px;
  border: 1px solid var(--border-color);
  border-radius: 10px;
  background: var(--surface-color, transparent);
}

.tokenizer-empty-card {
  padding: 28px 16px;
  border: 1px dashed var(--border-color);
  border-radius: 10px;
  text-align: center;
  color: var(--text-secondary);
}

.tokenizer-rule-grid {
  display: grid;
  gap: 10px 12px;
  grid-template-columns: minmax(220px, 1.5fr) minmax(180px, 1fr) minmax(180px, 1fr) 110px;
}

.tokenizer-diag-grid {
  display: grid;
  gap: 12px;
  grid-template-columns: repeat(2, minmax(0, 1fr));
}

.tokenizer-field {
  display: flex;
  flex-direction: column;
  gap: 6px;
}

.tokenizer-field-label {
  display: block;
  font-size: 12px;
  font-weight: 500;
  color: var(--text-secondary);
}

.tokenizer-card-footer {
  justify-content: space-between;
  padding-top: 8px;
  border-top: 1px solid var(--divider-color, var(--border-color));
}

.tokenizer-kpi-grid {
  display: grid;
  gap: 10px;
  grid-template-columns: repeat(4, minmax(0, 1fr));
}

.tokenizer-kpi {
  display: flex;
  flex-direction: column;
  gap: 4px;
  padding: 10px 12px;
  border-radius: 8px;
  background: var(--surface-muted);
}

.tokenizer-kpi-label {
  font-size: 12px;
  color: var(--text-secondary);
}

.tokenizer-kpi-value {
  font-size: 20px;
  font-weight: 700;
  line-height: 1.2;
  color: var(--text-primary);
}

.tokenizer-kpi-text {
  font-size: 13px;
  font-weight: 600;
  color: var(--text-primary);
  word-break: break-word;
}

.tokenizer-diag-meta {
  display: flex;
  flex-direction: column;
  gap: 8px;
  padding-top: 4px;
}

.tokenizer-hash-btn {
  display: block;
  width: 100%;
  max-width: 100%;
  text-align: left;
  font-family: var(--font-code, monospace);
  font-size: 12px;
  line-height: 1.45;
  white-space: normal;
  word-break: break-all;
  overflow-wrap: anywhere;
  color: #2563eb;
}

html.dark .tokenizer-hash-btn {
  color: #60a5fa;
}

.tokenizer-task-card-head {
  justify-content: space-between;
}

.tokenizer-id-chips {
  display: flex;
  flex-wrap: wrap;
  gap: 6px;
}

.tokenizer-id-chip {
  padding: 2px 8px;
  border-radius: 6px;
  background: var(--surface-muted);
  font-family: var(--font-code, monospace);
  font-size: 12px;
  color: var(--text-primary);
}

.tokenizer-task-msg {
  margin: 0;
  color: var(--text-secondary);
  font-size: 13px;
  word-break: break-word;
}

.tokenizer-detail-head {
  justify-content: space-between;
}

.tokenizer-detail-title {
  margin: 0;
  font-size: 15px;
  font-weight: 600;
}

.tokenizer-detail-sub {
  margin: 4px 0 0;
}

.tokenizer-detail-meta {
  display: flex;
  flex-direction: column;
  gap: 8px;
  margin-top: 12px;
  padding: 10px 12px;
  border-radius: 8px;
  background: var(--surface-muted);
}

.tokenizer-detail-meta-row {
  display: grid;
  grid-template-columns: 108px minmax(0, 1fr);
  align-items: baseline;
  gap: 4px 12px;
  min-width: 0;
}

.tokenizer-detail-actions {
  margin-top: 12px;
}

.tokenizer-detail-block {
  margin-top: 12px;
  padding-top: 10px;
  border-top: 1px solid var(--divider-color, var(--border-color));
}

.tokenizer-file-list {
  display: flex;
  flex-direction: column;
  gap: 8px;
  margin-top: 12px;
}

.tokenizer-file-item {
  padding: 10px 12px;
  border-radius: 8px;
  background: var(--surface-muted);
}

.tokenizer-file-head {
  justify-content: space-between;
}

@media (min-width: 768px) {
  .tokenizer-panel {
    flex: 1;
    min-height: 0;
    overflow-y: auto;
  }
  .tokenizer-panel--table {
    overflow: hidden;
  }
  .tokenizer-panel > :not(.tokenizer-table-wrap) {
    flex-shrink: 0;
  }
  .tokenizer-table-wrap {
    flex: 1;
    min-height: 0;
  }
}

@media (max-width: 1024px) {
  .tokenizer-rule-grid {
    grid-template-columns: repeat(2, minmax(0, 1fr));
  }
  .tokenizer-kpi-grid {
    grid-template-columns: repeat(2, minmax(0, 1fr));
  }
}

@media (max-width: 767px) {
  .tokenizer-top-bar :deep(.seg-tabs.has-extra) {
    flex-wrap: wrap;
    row-gap: 6px;
    padding-bottom: 6px;
  }
  .tokenizer-header-actions {
    gap: 6px;
    padding-bottom: 0;
  }
  .tokenizer-diag-grid,
  .tokenizer-detail-meta-row {
    grid-template-columns: 1fr;
  }
}

@media (max-width: 640px) {
  .tokenizer-search {
    flex: 1;
    width: 160px;
  }
  .tokenizer-family {
    width: 135px;
  }
  .tokenizer-batch {
    width: 100%;
    margin-left: 0;
  }
  .tokenizer-batch-divider {
    display: none;
  }
  .tokenizer-operation {
    flex: 1;
    min-width: 130px;
  }
  .tokenizer-rule-grid {
    grid-template-columns: 1fr;
  }
}
</style>
