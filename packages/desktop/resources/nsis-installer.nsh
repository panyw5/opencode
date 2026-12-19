; Custom NSIS header injected by electron-builder via `nsis.include`.
; Avoids replacing `installer.nsi` so electron-builder still signs the uninstaller.
!macro customHeader
  ; Skip the full-file CRC32 pre-scan before the installer UI appears.
  ; Integrity is already verified by Azure Trusted Signing (Authenticode)
  ; and electron-updater's SHA-512 check in latest.yml.
  CRCCheck off
!macroend
