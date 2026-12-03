; Override electron-builder's default CHECK_APP_RUNNING.
; The default (per-user) check is:
;   tasklist /FI "IMAGENAME eq ${APP_EXECUTABLE_FILENAME}" | find.exe "${APP_EXECUTABLE_FILENAME}"
; find.exe does a substring search and is ANSI/code-page sensitive. With a
; Chinese exe name this false-positives (e.g. matches the installer itself or
; garbled output) and shows "无法关闭 / 请手动关闭然后重试" even when nothing
; is running. The exe is ASCII PhotoManager.exe; shortcuts keep the Chinese name.
!macro customCheckAppRunning
  nsExec::Exec `"$SYSDIR\taskkill.exe" /F /IM PhotoManager.exe /T`
  Pop $0
!macroend
