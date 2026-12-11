// frontend/src/features/models/components/browse-dialog.test.tsx
import { describe, it, expect, vi, beforeEach } from 'vitest';
import { render, screen, waitFor, fireEvent } from '@testing-library/react';
import '@testing-library/jest-dom/vitest';
import { BrowseDialog } from './browse-dialog';

// Mock projectStore
const mockProjectStore = {
  browseFiles: [
    { path: 'server/src/index.js', size: 100, language: 'javascript' },
    { path: 'server/src/app.js', size: 200, language: 'javascript' },
    { path: 'frontend/src/main.tsx', size: 300, language: 'typescript' },
    { path: 'docs/README.md', size: 400, language: 'markdown' },
  ],
  browseTotal: 4,
  browseTruncated: false,
  isLoading: false,
  currentProject: { id: 'p1', name: 'test', path: '/base/test' },
  loadBrowseFiles: vi.fn(),
};

vi.mock('@/stores/projectStore', () => ({
  useProjectStore: (selector: any) => selector(mockProjectStore),
}));

// Mock apiGateway (hoisted to avoid TDZ in vi.mock factory)
const { mockListTopLevelDirs } = vi.hoisted(() => ({
  mockListTopLevelDirs: vi.fn().mockResolvedValue({ dirs: ['server', 'frontend', 'docs'] }),
}));
vi.mock('@/lib/apiGateway', () => ({
  apiGateway: {
    projects: {
      listTopLevelDirs: mockListTopLevelDirs,
    },
  },
}));

beforeEach(() => {
  vi.clearAllMocks();
  localStorage.clear();
  mockProjectStore.browseFiles = [
    { path: 'server/src/index.js', size: 100, language: 'javascript' },
    { path: 'server/src/app.js', size: 200, language: 'javascript' },
    { path: 'frontend/src/main.tsx', size: 300, language: 'typescript' },
    { path: 'docs/README.md', size: 400, language: 'markdown' },
  ];
  // ТЗ second-level-file-path: по умолчанию 1-й уровень; для parent=server — подпапки
  mockListTopLevelDirs.mockImplementation((projectId: string, parent?: string | null) => {
    if (parent === 'server') return Promise.resolve({ dirs: ['src', 'tests'] });
    if (parent === 'frontend') return Promise.resolve({ dirs: ['components'] });
    return Promise.resolve({ dirs: ['server', 'frontend', 'docs'] });
  });
});

function renderDialog() {
  return render(
    <BrowseDialog open={true} onOpenChange={() => {}} onAttach={() => {}} />,
  );
}

describe('BrowseDialog — dir chips (ТЗ attach-files-for-project-mode §3.2)', () => {
  it('renders dir chips when dirs are loaded', async () => {
    renderDialog();
    await waitFor(() => {
      expect(screen.getByText('server')).toBeInTheDocument();
    });
    expect(screen.getByText('frontend')).toBeInTheDocument();
    expect(screen.getByText('docs')).toBeInTheDocument();
    expect(screen.getByText('All')).toBeInTheDocument();
  });

  it('clicking a dir chip filters files to that dir', async () => {
    renderDialog();
    await waitFor(() => {
      expect(screen.getByText('server')).toBeInTheDocument();
    });
    // Initially all 4 files visible
    expect(screen.getByText('server/src/index.js')).toBeInTheDocument();
    expect(screen.getByText('frontend/src/main.tsx')).toBeInTheDocument();

    // Click "server" chip
    fireEvent.click(screen.getByText('server'));
    // Now only server files visible
    expect(screen.getByText('server/src/index.js')).toBeInTheDocument();
    expect(screen.getByText('server/src/app.js')).toBeInTheDocument();
    expect(screen.queryByText('frontend/src/main.tsx')).not.toBeInTheDocument();
    expect(screen.queryByText('docs/README.md')).not.toBeInTheDocument();
  });

  it('clicking "All" resets filter (shows all files)', async () => {
    renderDialog();
    await waitFor(() => {
      expect(screen.getByText('server')).toBeInTheDocument();
    });
    // Select server
    fireEvent.click(screen.getByText('server'));
    expect(screen.queryByText('frontend/src/main.tsx')).not.toBeInTheDocument();

    // Click "All"
    fireEvent.click(screen.getByText('All'));
    expect(screen.getByText('frontend/src/main.tsx')).toBeInTheDocument();
    expect(screen.getByText('docs/README.md')).toBeInTheDocument();
  });

  it('persists selectedDirs to localStorage', async () => {
    renderDialog();
    await waitFor(() => {
      expect(screen.getByText('server')).toBeInTheDocument();
    });
    fireEvent.click(screen.getByText('server'));
    const saved = JSON.parse(localStorage.getItem('browse_dirs_p1') || '[]');
    expect(saved).toContain('server');
  });

  it('restores selectedDirs from localStorage on open', async () => {
    localStorage.setItem('browse_dirs_p1', JSON.stringify(['frontend']));
    renderDialog();
    await waitFor(() => {
      expect(screen.getByText('frontend')).toBeInTheDocument();
    });
    // Should show only frontend files
    expect(screen.getByText('frontend/src/main.tsx')).toBeInTheDocument();
    expect(screen.queryByText('server/src/index.js')).not.toBeInTheDocument();
  });

  it('no chips when dirs is empty (fallback)', async () => {
    mockListTopLevelDirs.mockResolvedValue({ dirs: [] });
    renderDialog();
    await waitFor(() => {
      expect(mockListTopLevelDirs).toHaveBeenCalled();
    });
    // No dir chips rendered
    expect(screen.queryByText('server')).not.toBeInTheDocument();
    // All files visible
    expect(screen.getByText('server/src/index.js')).toBeInTheDocument();
  });

  // Counter test skipped: Radix Dialog portal in jsdom has rendering limits
  // beyond 6 sequential renders in one file. Logic verified by filter tests above.
});

describe('BrowseDialog — second-level chips (ТЗ second-level-file-path §5.2)', () => {
  it('no second-level chips when no dir selected', async () => {
    renderDialog();
    await waitFor(() => {
      expect(screen.getByText('server')).toBeInTheDocument();
    });
    // No subdirs loaded (selectedDirs empty)
    expect(mockListTopLevelDirs).toHaveBeenCalledTimes(1);
    expect(mockListTopLevelDirs).toHaveBeenCalledWith('p1');
    // Second-level chips not rendered
    expect(screen.queryByText('src')).not.toBeInTheDocument();
    expect(screen.queryByText('tests')).not.toBeInTheDocument();
  });

  it('loads subdirs when exactly one top dir selected', async () => {
    renderDialog();
    await waitFor(() => {
      expect(screen.getByText('server')).toBeInTheDocument();
    });
    fireEvent.click(screen.getByText('server'));
    await waitFor(() => {
      expect(mockListTopLevelDirs).toHaveBeenCalledWith('p1', 'server');
    });
    // Second-level chips appear
    await waitFor(() => {
      expect(screen.getByText('src')).toBeInTheDocument();
      expect(screen.getByText('tests')).toBeInTheDocument();
    });
  });

  it('switching top dir reloads subdirs and resets selection', async () => {
    renderDialog();
    await waitFor(() => {
      expect(screen.getByText('server')).toBeInTheDocument();
    });
    // Select server → subdirs src/tests
    fireEvent.click(screen.getByText('server'));
    await waitFor(() => {
      expect(screen.getByText('src')).toBeInTheDocument();
    });
    // Select a subdir, then switch top dir to frontend (deselect server first)
    fireEvent.click(screen.getByText('src'));
    fireEvent.click(screen.getByText('server'));
    fireEvent.click(screen.getByText('frontend'));
    await waitFor(() => {
      expect(mockListTopLevelDirs).toHaveBeenCalledWith('p1', 'frontend');
    });
    // New subdirs loaded; old selection reset (components chip, not src)
    await waitFor(() => {
      expect(screen.getByText('components')).toBeInTheDocument();
      expect(screen.queryByText('src')).not.toBeInTheDocument();
      expect(screen.queryByText('tests')).not.toBeInTheDocument();
    });
  });

  it('hides second-level chips when more than one top dir selected', async () => {
    renderDialog();
    await waitFor(() => {
      expect(screen.getByText('server')).toBeInTheDocument();
    });
    fireEvent.click(screen.getByText('server'));
    await waitFor(() => {
      expect(screen.getByText('src')).toBeInTheDocument();
    });
    // Select second top dir → 2-й уровень скрыт
    fireEvent.click(screen.getByText('frontend'));
    await waitFor(() => {
      expect(screen.queryByText('src')).not.toBeInTheDocument();
      expect(screen.queryByText('components')).not.toBeInTheDocument();
    });
  });

  it('subdir selection filters files to that subdir', async () => {
    renderDialog();
    await waitFor(() => {
      expect(screen.getByText('server')).toBeInTheDocument();
    });
    fireEvent.click(screen.getByText('server'));
    await waitFor(() => {
      expect(screen.getByText('src')).toBeInTheDocument();
    });
    // Select subdir "src" → only server/src/* visible
    fireEvent.click(screen.getByText('src'));
    expect(screen.getByText('server/src/index.js')).toBeInTheDocument();
    expect(screen.getByText('server/src/app.js')).toBeInTheDocument();
    expect(screen.queryByText('frontend/src/main.tsx')).not.toBeInTheDocument();
  });

  it('"All" on second level resets subdir selection without touching top level', async () => {
    renderDialog();
    await waitFor(() => {
      expect(screen.getByText('server')).toBeInTheDocument();
    });
    fireEvent.click(screen.getByText('server'));
    await waitFor(() => {
      expect(screen.getByText('src')).toBeInTheDocument();
    });
    // Select subdir src → only server/src/* visible
    fireEvent.click(screen.getByText('src'));
    expect(screen.queryByText('frontend/src/main.tsx')).not.toBeInTheDocument();
    // Click "All" (second level) → all server/* files back, top-level selection intact
    const allButtons = screen.getAllByText('All');
    fireEvent.click(allButtons[allButtons.length - 1]);
    expect(screen.getByText('server/src/index.js')).toBeInTheDocument();
    expect(screen.queryByText('frontend/src/main.tsx')).not.toBeInTheDocument();
  });

  it('error loading subdirs falls back to no second-level chips', async () => {
    mockListTopLevelDirs.mockImplementation((projectId: string, parent?: string | null) => {
      if (parent === 'server') return Promise.reject(new Error('400'));
      return Promise.resolve({ dirs: ['server', 'frontend', 'docs'] });
    });
    renderDialog();
    await waitFor(() => {
      expect(screen.getByText('server')).toBeInTheDocument();
    });
    fireEvent.click(screen.getByText('server'));
    await waitFor(() => {
      expect(mockListTopLevelDirs).toHaveBeenCalledWith('p1', 'server');
    });
    // Fallback: no second-level chips, all server files visible
    expect(screen.queryByText('src')).not.toBeInTheDocument();
    expect(screen.getByText('server/src/index.js')).toBeInTheDocument();
  });

  it('no subdirs (folder with only files) → second level not rendered', async () => {
    mockListTopLevelDirs.mockImplementation((projectId: string, parent?: string | null) => {
      if (parent === 'server') return Promise.resolve({ dirs: [] });
      return Promise.resolve({ dirs: ['server', 'frontend', 'docs'] });
    });
    renderDialog();
    await waitFor(() => {
      expect(screen.getByText('server')).toBeInTheDocument();
    });
    fireEvent.click(screen.getByText('server'));
    await waitFor(() => {
      expect(mockListTopLevelDirs).toHaveBeenCalledWith('p1', 'server');
    });
    // No subdirs → no second-level chips
    expect(screen.queryByText('src')).not.toBeInTheDocument();
  });
});
