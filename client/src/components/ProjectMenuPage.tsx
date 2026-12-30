import ProjectIcon from './ProjectIcon';
import { Bot, FolderGit2, Sparkles } from 'lucide-react';
import { AgentConfigSection, ProjectsSection, type NavigatingProps } from './SettingsPage';
import BackgroundAgentsSection from './BackgroundAgentsSection';
import { projectSettingsView } from '@shared/utils/projectSettingsSections';

const TAB_META = {
  agents: { label: 'Agents', Icon: Bot },
  'background-agents': { label: 'Background Agents', Icon: Sparkles },
  settings: { label: 'Project settings', Icon: FolderGit2 },
} as Record<string, any>;

/**
 * Per-project settings moved out of global Settings into the sidebar
 * "{project name} Menu" (Agents, Background Agents, Project settings).
 */
export default function ProjectMenuPage({
  projectId,
  project,
  tab = 'agents',
  settingsSection,
  projects = [],
  agents = [],
  onAgentsChange,
  onProjectsChange,
  onNavigate,
  onSessionStarted,
  showToast,
}: NavigatingProps) {
  const activeTab = TAB_META[tab] ? tab : 'agents';
  const meta = TAB_META[activeTab];
  const Icon = meta.Icon;
  const projectName = project?.name || 'Project';

  return (
    <div className="flex-1 overflow-y-auto p-4 md:p-6">
      <div className="max-w-4xl mx-auto">
        <div className="flex items-center gap-2 mb-1">
          <ProjectIcon project={project} className="w-2.5 h-2.5 rounded-sm flex-shrink-0" />
          <h2 className="text-lg font-semibold text-white truncate">{projectName}</h2>
          <span className="text-gray-600">·</span>
          <span className="text-sm text-gray-400 flex items-center gap-1.5 truncate">
            <Icon size={16} className="flex-shrink-0" />
            {meta.label}
          </span>
        </div>
        <p className="text-xs text-gray-500 mb-6">
          Project-scoped settings. Open{' '}
          <strong className="text-gray-400">{projectName} Menu</strong> in the sidebar to switch
          sections.
        </p>

        {activeTab === 'agents' && (
          <AgentConfigSection
            agents={agents}
            projects={projects}
            projectId={projectId}
            onAgentsChange={onAgentsChange}
            showToast={showToast}
          />
        )}
        {activeTab === 'background-agents' && (
          <BackgroundAgentsSection
            projects={projects}
            projectId={projectId}
            onProjectsChange={onProjectsChange}
            onNavigate={onNavigate}
            showToast={showToast}
          />
        )}
        {activeTab === 'settings' && (
          <ProjectsSection
            projects={projects}
            projectId={projectId}
            onProjectsChange={onProjectsChange}
            showToast={showToast}
            onSessionStarted={onSessionStarted}
            onNavigate={onNavigate}
            section={settingsSection}
            onSectionChange={(section: any) => onNavigate(projectSettingsView(projectId, section))}
          />
        )}
      </div>
    </div>
  );
}

export { TAB_META };
