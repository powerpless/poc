// Built-in workflow templates. Domain specifics (channel, style, platform, formats) are intentionally
// absent: they come from the project's profile and knowledge base. Templates are editable in the UI.
import type { WorkflowStageDef } from '@agent-hub/shared';

const stage = (s: Partial<WorkflowStageDef> & Pick<WorkflowStageDef, 'key' | 'name' | 'description'>): WorkflowStageDef => ({
  role: 'executor',
  instructions: '',
  inputStages: [],
  outputs: [],
  acceptanceCriteria: '',
  requiresReview: true,
  requiresApproval: false,
  ...s,
});

/**
 * revision: bumped when the built-in definition changes. An untouched built-in template (never edited by
 * the user) is upgraded to the new revision; user-edited copies are left alone.
 */
export const MEDIA_PRODUCTION: { key: string; revision: number; name: string; description: string; autoRecoverStale: boolean; stages: WorkflowStageDef[] } = {
  key: 'media-production',
  revision: 2,
  autoRecoverStale: true,
  name: 'Media Production',
  description:
    'Универсальный процесс производства медиа: от концепции до экспорта. Пользователь согласует три точки — концепцию, сценарий вместе с раскадровкой и финальный рендер; остальное проверяют агенты. Требования к каналу, стилю, форматам и платформе задаются профилем проекта.',
  stages: [
    stage({
      key: 'concept',
      name: 'Concept Discovery',
      description: 'Определить идею, аудиторию, цель и ключевое сообщение.',
      role: 'architect',
      instructions:
        'Сформулируй концепцию на основе цели проекта и профиля: идея, целевая аудитория, ключевое сообщение, тон, ограничения, критерии успеха. Если вариантов несколько — предложи 2–3 варианта для выбора пользователем.',
      outputs: ['Концепция (текст результата этапа)'],
      acceptanceCriteria: 'Концепция однозначна, соответствует цели проекта и требованиям профиля.',
      requiresReview: false,
      requiresApproval: true,
    }),
    stage({
      key: 'research',
      name: 'Research',
      description: 'Собрать факты, референсы и материалы по теме.',
      inputStages: ['concept'],
      outputs: ['RESEARCH: research/research.md — факты с источниками'],
      acceptanceCriteria: 'Факты проверяемы, указаны источники, материал покрывает концепцию.',
    }),
    stage({
      key: 'script',
      name: 'Scriptwriting',
      description: 'Написать сценарий / текст на основе концепции и исследования.',
      inputStages: ['concept', 'research'],
      outputs: ['SCRIPT: script/script.md'],
      acceptanceCriteria: 'Сценарий соответствует концепции, опирается на исследование, укладывается в требования профиля по длительности и тону.',
    }),
    stage({
      key: 'storyboard',
      name: 'Storyboarding',
      description: 'Разбить сценарий на сцены и кадры и определить визуальную концепцию. Точка согласования: пользователь утверждает сценарий и визуальную концепцию вместе.',
      inputStages: ['script'],
      instructions: 'Раскадровка опирается на утверждённый агентами сценарий; опиши визуальную концепцию (стиль, композиция, цвета) в рамках требований профиля. В итоге этапа перечисли версию сценария, на которой построена раскадровка.',
      outputs: ['STORYBOARD: storyboard/storyboard.md — сцены, кадры, тайминг, визуальная концепция'],
      acceptanceCriteria: 'Каждая часть сценария покрыта сценами; тайминг согласован со сценарием; визуальная концепция описана.',
      requiresApproval: true,
    }),
    stage({
      key: 'assets',
      name: 'Asset Preparation',
      description: 'Подготовить визуальные и прочие ассеты по раскадровке.',
      inputStages: ['storyboard'],
      outputs: ['IMAGE / OTHER: assets/… — ассеты для каждой сцены', 'METADATA: assets/manifest.json — список ассетов'],
      acceptanceCriteria: 'Для каждой сцены раскадровки есть необходимые ассеты; манифест полный.',
    }),
    stage({
      key: 'audio',
      name: 'Audio Production',
      description: 'Озвучка, музыка и звуковые эффекты.',
      inputStages: ['script'],
      outputs: ['AUDIO: audio/… — дорожки озвучки и звука'],
      acceptanceCriteria: 'Озвучка совпадает с утверждённым сценарием; звук без артефактов.',
    }),
    stage({
      key: 'animation',
      name: 'Animation & Composition',
      description: 'Собрать сцены: анимация, монтаж, композиция.',
      inputStages: ['storyboard', 'assets', 'audio'],
      outputs: ['VIDEO / SOURCE_CODE: проект композиции и исходники сцен'],
      acceptanceCriteria: 'Композиция соответствует раскадровке и использует утверждённые ассеты и аудио.',
    }),
    stage({
      key: 'preview',
      name: 'Preview Render',
      description: 'Черновой рендер для проверки.',
      inputStages: ['animation'],
      outputs: ['VIDEO: render/preview.*'],
      acceptanceCriteria: 'Превью отражает весь материал; длительность и порядок сцен верны.',
    }),
    stage({
      key: 'qa',
      name: 'Quality Assurance',
      description: 'Проверить превью по критериям качества профиля.',
      role: 'architect',
      inputStages: ['preview', 'script', 'storyboard'],
      instructions: 'Проверь превью против сценария, раскадровки и критериев качества профиля. Результат этапа — QA-отчёт: найденные проблемы и вердикт.',
      outputs: ['REPORT: QA-отчёт (текст результата этапа)'],
      acceptanceCriteria: 'Все критерии качества профиля проверены; блокирующих проблем нет.',
      requiresReview: false,
    }),
    stage({
      key: 'final',
      name: 'Final Render',
      description: 'Финальный рендер в требуемых параметрах.',
      inputStages: ['qa', 'animation'],
      outputs: ['VIDEO: render/final.*'],
      acceptanceCriteria: 'Финальный рендер соответствует параметрам профиля и одобренному превью.',
      requiresApproval: true,
    }),
    stage({
      key: 'metadata',
      name: 'Metadata Preparation',
      description: 'Название, описание, теги, субтитры и прочие метаданные.',
      inputStages: ['script', 'final'],
      outputs: ['METADATA: metadata/metadata.json', 'SUBTITLE: metadata/subtitles.*'],
      acceptanceCriteria: 'Метаданные полны и соответствуют требованиям профиля; субтитры синхронны.',
    }),
    stage({
      key: 'export',
      name: 'Export',
      description: 'Собрать итоговый пакет поставки.',
      inputStages: ['final', 'metadata'],
      outputs: ['OTHER: export/… — итоговый пакет', 'REPORT: export/manifest.md — состав пакета'],
      acceptanceCriteria: 'Пакет содержит все утверждённые материалы в форматах, требуемых профилем.',
    }),
  ],
};
