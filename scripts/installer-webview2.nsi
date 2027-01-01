; Serial Studio (WebView2 单文件版) NSIS 安装/卸载脚本
; 由 scripts/build-webview2.mjs 传入 /DAPP_EXE /DOUT_FILE /DICON_FILE /DVERSION
Unicode true
Name "Serial Studio"
OutFile "${OUT_FILE}"
InstallDir "$LOCALAPPDATA\Programs\Serial Studio"
RequestExecutionLevel user
SetCompressor /SOLID lzma
Icon "${ICON_FILE}"
UninstallIcon "${ICON_FILE}"

Page directory
Page instfiles

UninstPage uninstConfirm
UninstPage instfiles

Section "Serial Studio" SEC_MAIN
    SetOutPath "$INSTDIR"
    File "/oname=SerialStudio.exe" "${APP_EXE}"

    CreateDirectory "$SMPROGRAMS\Serial Studio"
    CreateShortcut "$SMPROGRAMS\Serial Studio\Serial Studio.lnk" "$INSTDIR\SerialStudio.exe" "" "$INSTDIR\SerialStudio.exe" 0
    CreateShortcut "$DESKTOP\Serial Studio.lnk" "$INSTDIR\SerialStudio.exe" "" "$INSTDIR\SerialStudio.exe" 0

    WriteUninstaller "$INSTDIR\Uninstall.exe"
    WriteRegStr HKCU "Software\Microsoft\Windows\CurrentVersion\Uninstall\Serial Studio" "DisplayName" "Serial Studio"
    WriteRegStr HKCU "Software\Microsoft\Windows\CurrentVersion\Uninstall\Serial Studio" "DisplayVersion" "${VERSION}"
    WriteRegStr HKCU "Software\Microsoft\Windows\CurrentVersion\Uninstall\Serial Studio" "DisplayIcon" "$INSTDIR\SerialStudio.exe,0"
    WriteRegStr HKCU "Software\Microsoft\Windows\CurrentVersion\Uninstall\Serial Studio" "InstallLocation" "$INSTDIR"
    WriteRegStr HKCU "Software\Microsoft\Windows\CurrentVersion\Uninstall\Serial Studio" "UninstallString" '"$INSTDIR\Uninstall.exe"'
    WriteRegDWORD HKCU "Software\Microsoft\Windows\CurrentVersion\Uninstall\Serial Studio" "NoModify" 1
    WriteRegDWORD HKCU "Software\Microsoft\Windows\CurrentVersion\Uninstall\Serial Studio" "NoRepair" 1
SectionEnd

Section "Uninstall"
    ; 切离安装目录，确保卸载器能删除自身所在文件夹
    SetOutPath "$TEMP"
    Delete "$INSTDIR\SerialStudio.exe"
    Delete "$INSTDIR\Uninstall.exe"
    RMDir "$INSTDIR"

    Delete "$DESKTOP\Serial Studio.lnk"
    Delete "$SMPROGRAMS\Serial Studio\Serial Studio.lnk"
    RMDir "$SMPROGRAMS\Serial Studio"
    DeleteRegKey HKCU "Software\Microsoft\Windows\CurrentVersion\Uninstall\Serial Studio"
SectionEnd
