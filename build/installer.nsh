; Windows Installer customization for 相册 (Photos App)
;  1) Preserves <INSTDIR>\resources\models across upgrades AND same-version reinstalls:
;     - customInit backs up existing models BEFORE uninstallOldVersion runs (works even when upgrading from older installers).
;     - customRemoveFiles also guards models inside the uninstaller during silent updates.
;     - customInstall restores preserved models back into <INSTDIR>\resources\models (instant Rename on same drive, CopyFiles cross-drive).
;     - Only manual in-app model import overwrites old model files.
;  2) Eliminates double black console flashes & duplicate UAC prompts during install/upgrade:
;     - Skips firewall removal on silent upgrades.
;     - Checks firewall rule & model directory permissions silently first; skips UAC entirely if already configured.
;     - When elevation is required, shows ONE clear Chinese explanation dialog and runs netsh + icacls invisibly via wscript.exe (0 black console flashes!).

!macro customCheckAppRunning
  Push $R0
  Push $R1
  nsExec::ExecToStack '"$SYSDIR\taskkill.exe" /F /T /IM "${APP_EXECUTABLE_FILENAME}"'
  Pop $R0
  Pop $R1
  Sleep 600
  Pop $R1
  Pop $R0
!macroend

!ifndef BUILD_UNINSTALLER
Var /GLOBAL PhotosModelsBak

Function PhotosBackupModelsFromDir
  Exch $R0 ; candidate install dir
  Push $R1
  StrCmp $R0 "" pbm_done
  StrCmp $PhotosModelsBak "" 0 pbm_done
  IfFileExists "$R0\resources\models\*.*" 0 pbm_done
  ; 仅在目录内确实存在模型文件时才执行搬移/备份
  StrCpy $R1 "0"
  IfFileExists "$R0\resources\models\face\*.*" 0 +2
    StrCpy $R1 "1"
  IfFileExists "$R0\resources\models\clipcn\*.*" 0 +2
    StrCpy $R1 "1"
  IfFileExists "$R0\resources\models\scene\*.*" 0 +2
    StrCpy $R1 "1"
  StrCmp $R1 "0" pbm_done

  ; 同盘优先原子重命名到父目录旁（1ms 零拷贝，不占双倍空间）
  GetFullPathName $R1 "$R0\..\.photos_models_preserve"
  RMDir /r "$R1"
  ClearErrors
  Rename "$R0\resources\models" "$R1"
  IfErrors pbm_fallback
    StrCpy $PhotosModelsBak "$R1"
    Goto pbm_done

  pbm_fallback:
    ; 父目录只读或跨权限时兜底复制到 $TEMP
    CreateDirectory "$TEMP\PhotosApp_ModelsBackup"
    ClearErrors
    CopyFiles /SILENT "$R0\resources\models\*" "$TEMP\PhotosApp_ModelsBackup"
    IfErrors pbm_done
    StrCpy $PhotosModelsBak "$TEMP\PhotosApp_ModelsBackup"

  pbm_done:
  Pop $R1
  Pop $R0
FunctionEnd

!macro customInit
  StrCpy $PhotosModelsBak ""
  ; 优先检测当前注册表记录的历史安装位置（覆盖安装/升级/重装同版本均可无损保留）
  ReadRegStr $R8 HKLM "${INSTALL_REGISTRY_KEY}" InstallLocation
  ${If} $R8 != ""
    Push "$R8"
    Call PhotosBackupModelsFromDir
  ${EndIf}
  ReadRegStr $R8 HKCU "${INSTALL_REGISTRY_KEY}" InstallLocation
  ${If} $R8 != ""
    Push "$R8"
    Call PhotosBackupModelsFromDir
  ${EndIf}
  ${If} $INSTDIR != ""
    Push "$INSTDIR"
    Call PhotosBackupModelsFromDir
  ${EndIf}
!macroend
!endif

!macro customRemoveFiles
  ; 静默升级/同版本重装时，兜底保护 $INSTDIR\resources\models（兼容直接调用旧版逻辑的场景）
  ${If} ${Silent}
  ${OrIf} ${isUpdated}
    IfFileExists "$INSTDIR\resources\models\*.*" 0 crf_skip_bak
      GetFullPathName $R9 "$INSTDIR\..\.photos_models_preserve"
      IfFileExists "$R9\*.*" crf_skip_bak
      ClearErrors
      Rename "$INSTDIR\resources\models" "$R9"
      IfErrors 0 crf_skip_bak
        CreateDirectory "$TEMP\PhotosApp_ModelsBackup"
        CopyFiles /SILENT "$INSTDIR\resources\models\*" "$TEMP\PhotosApp_ModelsBackup"
    crf_skip_bak:
  ${EndIf}
  RMDir /r $INSTDIR
!macroend

!macro customInstall
  ; 若存在升级前暂存的模型目录，无损恢复到新安装位置（不覆盖已有文件，仅手工导入才覆盖）
  StrCpy $R7 ""
  !ifndef BUILD_UNINSTALLER
    ${If} $PhotosModelsBak != ""
    ${AndIf} ${FileExists} "$PhotosModelsBak\*.*"
      StrCpy $R7 "$PhotosModelsBak"
    ${EndIf}
  !endif
  ${If} $R7 == ""
    GetFullPathName $R8 "$INSTDIR\..\.photos_models_preserve"
    IfFileExists "$R8\*.*" 0 +2
      StrCpy $R7 "$R8"
  ${EndIf}
  ${If} $R7 == ""
    IfFileExists "$TEMP\PhotosApp_ModelsBackup\*.*" 0 +2
      StrCpy $R7 "$TEMP\PhotosApp_ModelsBackup"
  ${EndIf}

  ${If} $R7 != ""
    CreateDirectory "$INSTDIR\resources"
    IfFileExists "$INSTDIR\resources\models\face\*.*" ci_models_ready
    IfFileExists "$INSTDIR\resources\models\clipcn\*.*" ci_models_ready
      ; 目标尚无模型文件：优先同盘 Rename（1ms 零拷贝），跨盘则 CopyFiles 后清理暂存
      RMDir "$INSTDIR\resources\models"
      ClearErrors
      Rename "$R7" "$INSTDIR\resources\models"
      IfErrors 0 ci_models_ready
        CreateDirectory "$INSTDIR\resources\models"
        CopyFiles /SILENT "$R7\*" "$INSTDIR\resources\models"
        RMDir /r "$R7"
    ci_models_ready:
  ${EndIf}

  CreateDirectory "$INSTDIR\resources\models"
  CreateDirectory "$INSTDIR\resources\models\face"
  CreateDirectory "$INSTDIR\resources\models\clipcn"
  CreateDirectory "$INSTDIR\resources\models\scene"

  ; 静默检查当前程序是否已在 Windows 防火墙白名单中（无黑框、无提权弹窗）
  nsExec::ExecToStack '"$SYSDIR\netsh.exe" advfirewall firewall show rule name="PhotosApp-Inbound" verbose'
  Pop $1
  Pop $2
  StrCpy $3 "0"
  ${If} $1 == 0
    Push "$2"
    Push "$appExe"
    Call PhotosStrContains
    Pop $4
    ${If} $4 != ""
      StrCpy $3 "1"
    ${EndIf}
  ${EndIf}

  ; 仅在未放行防火墙或目录不可写时才申请权限
  ClearErrors
  FileOpen $5 "$INSTDIR\resources\models\.perm_test" w
  IfErrors 0 +3
    StrCpy $6 "0"
    Goto +3
  FileClose $5
  Delete "$INSTDIR\resources\models\.perm_test"
  StrCpy $6 "1"

  ${If} $3 == "0"
  ${OrIf} $6 == "0"
    UserInfo::GetAccountType
    Pop $0
    ${If} $0 == "Admin"
      nsExec::ExecToLog '"$SYSDIR\netsh.exe" advfirewall firewall delete rule name="PhotosApp-Inbound"'
      Pop $1
      nsExec::ExecToLog '"$SYSDIR\netsh.exe" advfirewall firewall add rule name="PhotosApp-Inbound" dir=in action=allow program="$appExe" enable=yes profile=any protocol=TCP'
      Pop $1
      nsExec::ExecToLog '"$SYSDIR\icacls.exe" "$INSTDIR\resources\models" /grant *S-1-5-32-545:(OI)(CI)M /T /C /Q'
      Pop $1
    ${Else}
      ; 只弹出一次明确提示，通过 wscript.exe 隐藏运行，彻底杜绝闪烁两次黑屏
      MessageBox MB_YESNO|MB_ICONINFORMATION "安装即将完成，需要申请一次管理员权限：$\r$\n$\r$\n1. 将「相册」加入 Windows 防火墙白名单（允许手机或局域网访问网页版）；$\r$\n2. 授权模型包目录写入权限（后续导入人脸/场景模型包无需再次提权）。$\r$\n$\r$\n是否现在授权？" IDNO skip_elevate
      FileOpen $7 "$PLUGINSDIR\setup_perms.vbs" w
      FileWrite $7 'Set sh = CreateObject("WScript.Shell")$\r$\n'
      FileWrite $7 'sh.Run """$SYSDIR\netsh.exe"" advfirewall firewall delete rule name=""PhotosApp-Inbound""", 0, True$\r$\n'
      FileWrite $7 'sh.Run """$SYSDIR\netsh.exe"" advfirewall firewall add rule name=""PhotosApp-Inbound"" dir=in action=allow program=""$appExe"" enable=yes profile=any protocol=TCP", 0, True$\r$\n'
      FileWrite $7 'sh.Run """$SYSDIR\icacls.exe"" ""$INSTDIR\resources\models"" /grant *S-1-5-32-545:(OI)(CI)M /T /C /Q", 0, True$\r$\n'
      FileClose $7
      ExecShellWait "runas" "$SYSDIR\wscript.exe" '//B //Nologo "$PLUGINSDIR\setup_perms.vbs"' SW_HIDE
      Delete "$PLUGINSDIR\setup_perms.vbs"
      skip_elevate:
    ${EndIf}
  ${EndIf}
  System::Call 'shell32::SHChangeNotify(i 0x08000000, i 0, i 0, i 0)'
!macroend

!macro customUnInstall
  ; 升级覆盖时 NSIS 会静默触发旧版卸载，此处跳过防火墙删除，彻底避免升级时闪黑屏与重复确认弹窗
  IfSilent skip_fw_rm
  UserInfo::GetAccountType
  Pop $0
  ${If} $0 == "Admin"
    nsExec::ExecToLog '"$SYSDIR\netsh.exe" advfirewall firewall delete rule name="PhotosApp-Inbound"'
    Pop $1
  ${EndIf}
  skip_fw_rm:
!macroend

; 辅助函数：大小写不敏感子串判断（用于核验防火墙规则是否已指向当前 $appExe）
!ifndef BUILD_UNINSTALLER
Function PhotosStrContains
  Exch $R1 ; needle
  Exch
  Exch $R2 ; haystack
  Push $R3
  Push $R4
  Push $R5
  Push $R6
  StrLen $R3 $R1
  StrLen $R4 $R2
  StrCpy $R5 0
  sc_loop:
    StrCpy $R6 $R2 $R3 $R5
    StrCmp $R6 $R1 sc_found
    IntCmp $R5 $R4 sc_notfound 0 sc_notfound
    IntOp $R5 $R5 + 1
    Goto sc_loop
  sc_found:
    StrCpy $R1 $R6
    Goto sc_done
  sc_notfound:
    StrCpy $R1 ""
  sc_done:
  Pop $R6
  Pop $R5
  Pop $R4
  Pop $R3
  Pop $R2
  Exch $R1
FunctionEnd
!endif
