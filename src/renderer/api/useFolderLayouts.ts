/**
 * The user's own folder groups (RTM F-27c, F-27d), read once from main and saved through it.
 * Shown at once and saved behind: a group is only how the list looks, so the sidebar does not
 * wait on a file write. If main refuses or there is no bridge, `notice` says it was not kept.
 */
import { useCallback, useEffect, useRef, useState } from 'react';

import { emptyLayout, type FolderLayout, type FolderLayouts } from '../../shared/folder-layout';
import { getFolderLayouts, setFolderLayout } from './bridge';

export interface FolderLayoutControls {
  layouts: ReadonlyMap<string, FolderLayout>;
  layoutFor: (hostId: string) => FolderLayout;
  save: (hostId: string, layout: FolderLayout) => void;
  /** Said once a change could not be remembered; null otherwise. */
  notice: string | null;
}

export function useFolderLayouts(): FolderLayoutControls {
  const [layouts, setLayouts] = useState<ReadonlyMap<string, FolderLayout>>(new Map());
  const [notice, setNotice] = useState<string | null>(null);
  // A change made before the first read answered must not be overwritten by that read.
  const changed = useRef(false);

  useEffect(() => {
    let live = true;
    void getFolderLayouts().then((saved: FolderLayouts) => {
      if (live && !changed.current) {
        setLayouts(new Map(Object.entries(saved)));
      }
    });
    return () => {
      live = false;
    };
  }, []);

  const save = useCallback((hostId: string, layout: FolderLayout) => {
    changed.current = true;
    setLayouts((previous) => new Map(previous).set(hostId, layout));
    void setFolderLayout(hostId, layout).then((kept) => {
      setNotice(kept ? null : 'That folder change is shown now but could not be saved for next time.');
    });
  }, []);

  const layoutFor = useCallback((hostId: string) => layouts.get(hostId) ?? emptyLayout(), [layouts]);

  return { layouts, layoutFor, save, notice };
}
