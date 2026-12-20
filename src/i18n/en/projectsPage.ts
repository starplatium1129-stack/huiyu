import type { ProjectsPageMessageKey } from '../projectsPage'

export default {
  title: "Projects",
  shotCount: "{title} · Shots: {length}",
  films: "Short films",
  importHelp: "Select a project, then choose “Import previous storyboard draft” on the storyboard timeline.",
  current: "Current project",
  newProject: "Create a project",
  name: "New project name",
  nameHint: "For example, Station After the Rain",
  create: "Create project",
  created: "Created “{created}”. After finishing this shot, switch to it under Current project.",
  reload: "Reload projects",
  loading: "Loading projects…",
  emptyTitle: "Start your first storyboard project",
  emptyHint: "Create a project to keep character settings, reference assets, first and last keyframes, and film shots together.",
  workbench: "Shot workbench",
  keyframes: "Keyframe studio",
  storyboard: "Storyboard video",
  retry: "Could not load. Try again.",
  notFound: "The selected project is not in this library",
  assetsNotReady: "Asset library not ready",
} satisfies Readonly<Record<ProjectsPageMessageKey, string>>
