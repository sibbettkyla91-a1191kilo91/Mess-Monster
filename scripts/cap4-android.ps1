<#
CAP-4 Android storage-capacity test (V2-06 item 3).
Procedure: docs/receipt-retention/CAP4_PROCEDURE.md

The script builds a separate test app, com.messmonster.app.cap4, and
installs it beside the real app. It runs the storage probe, saves the
result, then uninstalls the test app.
It never installs, launches, clears or uninstalls com.messmonster.app,
so existing saves are not touched.

Owner steps: connect the phone over USB with USB debugging on, then run
    powershell -ExecutionPolicy Bypass -File scripts\cap4-android.ps1
from the repository root.
#>
param(
  [string]$Serial = "",        # adb device serial, when more than one is connected
  [int]$TimeoutMinutes = 15,
  [switch]$KeepApp             # leave the test app installed afterwards
)

$ErrorActionPreference = "Stop"
$TestPackage = "com.messmonster.app.cap4"
$RealPackage = "com.messmonster.app"
$Root = Split-Path -Parent $PSScriptRoot
$Out = Join-Path $Root "cap4-results"
$Marker = Join-Path $Root "android\.cap4-build"

function Fail($msg) { Write-Host "CAP-4: $msg" -ForegroundColor Red; exit 1 }
function Step($msg) { Write-Host "CAP-4: $msg" -ForegroundColor Cyan }

# --- tools -----------------------------------------------------------------
$Sdk = if ($env:ANDROID_HOME) { $env:ANDROID_HOME } else { Join-Path $env:LOCALAPPDATA "Android\Sdk" }
$Adb = Join-Path $Sdk "platform-tools\adb.exe"
if (-not (Test-Path $Adb)) { Fail "adb not found at $Adb. Install Android Studio (SDK platform-tools)." }
if (-not $env:JAVA_HOME) {
  $jbr = "C:\Program Files\Android\Android Studio\jbr"
  if (Test-Path $jbr) { $env:JAVA_HOME = $jbr } else { Fail "No JDK. Install Android Studio or set JAVA_HOME." }
}
$env:ANDROID_HOME = $Sdk

function Adb { if ($Serial) { & $Adb -s $Serial @args } else { & $Adb @args } }

# --- device ----------------------------------------------------------------
$devices = @(& $Adb devices | Select-String "\tdevice$" | ForEach-Object { ($_ -split "\t")[0] })
if (-not $Serial) {
  if ($devices.Count -eq 0) { Fail "No phone found. Connect it by USB, turn on USB debugging, and accept the prompt on the phone." }
  if ($devices.Count -gt 1) { Fail "More than one device: rerun with -Serial <id>. Devices: $($devices -join ', ')" }
  $Serial = $devices[0]
} elseif ($devices -notcontains $Serial) { Fail "Device $Serial is not connected." }
$model = (Adb shell getprop ro.product.model).Trim()
$sdkLevel = (Adb shell getprop ro.build.version.sdk).Trim()
Step "Phone: $model (Android API $sdkLevel)"
$hasReal = [bool](Adb shell pm list packages $RealPackage | Select-String "package:$RealPackage$")
Step ("The real app is " + ($(if ($hasReal) { "installed. It will not be touched." } else { "not installed." })))

# --- build (separate package, generated android/ folder only) --------------
Set-Location $Root
if ((Test-Path "android") -and -not (Test-Path $Marker)) {
  Fail "An android/ folder exists that this script did not create. Move it aside first, so it is not overwritten."
}
Step "Building the test app (first build can take 10-20 minutes)..."
$env:APP_VARIANT = "cap4"
& npx expo prebuild --platform android --clean --no-install
if ($LASTEXITCODE -ne 0) { Fail "prebuild failed." }
New-Item -ItemType File -Force $Marker | Out-Null
$gradle = Get-Content "android\app\build.gradle" -Raw
if ($gradle -notmatch "applicationId\s+['""]$([regex]::Escape($TestPackage))['""]") {
  Fail "Safety stop: the generated app is not $TestPackage."
}
Push-Location android
& .\gradlew.bat assembleRelease --console=plain
$code = $LASTEXITCODE
Pop-Location
if ($code -ne 0) { Fail "Gradle build failed." }
$Apk = Get-ChildItem "android\app\build\outputs\apk\release\*.apk" | Select-Object -First 1
if (-not $Apk) { Fail "No APK produced." }

# --- run -------------------------------------------------------------------
Step "Installing $TestPackage (separate from the real app)..."
Adb install -r $Apk.FullName | Out-Host
if ($LASTEXITCODE -ne 0) { Fail "Install failed." }
Adb shell pm clear $TestPackage | Out-Null   # the TEST app's data only
Adb logcat -c
Step "Running the probe. Keep the phone unlocked; the screen says when it is done."
Adb shell monkey -p $TestPackage -c android.intent.category.LAUNCHER 1 | Out-Null

New-Item -ItemType Directory -Force $Out | Out-Null
$stamp = Get-Date -Format "yyyyMMdd-HHmmss"
$logFile = Join-Path $Out "cap4-$stamp-logcat.txt"
$deadline = (Get-Date).AddMinutes($TimeoutMinutes)
$result = $null
while ((Get-Date) -lt $deadline -and -not $result) {
  Start-Sleep -Seconds 10
  $lines = Adb logcat -d -s ReactNativeJS:V
  $lines | Set-Content $logFile
  $hit = $lines | Select-String "CAP4_(RESULT|ERROR) " | Select-Object -Last 1
  if ($hit) { $result = $hit.Line }
}

# --- results and cleanup -----------------------------------------------------
if (-not $KeepApp) { Adb uninstall $TestPackage | Out-Null; Step "Test app removed." }
if (-not $result) { Fail "No result within $TimeoutMinutes minutes. Log: $logFile" }
if ($result -match "CAP4_ERROR (.*)$") { Fail "Probe stopped: $($Matches[1]). Log: $logFile" }
$json = $result.Substring($result.IndexOf("CAP4_RESULT ") + 12)
$report = $json | ConvertFrom-Json
$report.device | Add-Member -NotePropertyName model -NotePropertyValue $model -Force
$report.device | Add-Member -NotePropertyName apiLevel -NotePropertyValue $sdkLevel -Force
$resultFile = Join-Path $Out "cap4-$stamp.json"
$report | ConvertTo-Json -Depth 10 | Set-Content $resultFile
Step "Done. Result: $resultFile"
Write-Host ("  filled: {0} KiB, stopped by {1}" -f [math]::Round($report.capacity.filledBytes / 1024), $report.capacity.stoppedBy)
Write-Host ("  saves intact while full: {0}; recovered after freeing: {1}; cleaned up: {2}" -f `
  $report.isolation.controlRowsIntact, $report.recovery.smallWriteAfterFree.ok, $report.cleanup.ok)
Write-Host "Attach the result file to PR #43 (or send it to Claude)."
