Option Explicit
' Hidden logon launcher for the Windows-native HDR stack.
' Place a shortcut to this file in the user's Startup folder
' (scripts\install-autostart.ps1 does that).
Dim shell, fso, base, script
Set shell = CreateObject("WScript.Shell")
Set fso = CreateObject("Scripting.FileSystemObject")
base = fso.GetParentFolderName(WScript.ScriptFullName)
script = fso.BuildPath(base, "start-all.ps1")

' Give Wi-Fi/DHCP a moment to settle before MySQL/Redis/frontend start.
WScript.Sleep 15000
shell.Run "powershell.exe -NoProfile -ExecutionPolicy Bypass -WindowStyle Hidden -File """ & script & """", 0, False
