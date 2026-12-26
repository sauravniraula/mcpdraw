import { create } from 'zustand'
import type { SyncStatus } from '../../../shared/cloud'

/** Whether the sync dialog is open, and how the sync with the cloud last stood. Only the desktop app has one. `begin` starts signing in as it opens. */
export const useSync = create<{ open: boolean; begin?: boolean; status: SyncStatus | null }>(() => ({ open: false, status: null }))
