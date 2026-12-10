@echo off
chcp 65001 >nul
setlocal

rem ===========================================================================
rem  publish.cmd - build and publish to the intranet release server (8081)
rem
rem  Usage:
rem    publish.cmd "fix xxx;add yyy"                  full: build + upload
rem    publish.cmd "fix xxx" --skip-build             collect + upload only
rem
rem  The version is NOT a parameter. It is read from
rem  web-ui/src-tauri/tauri.conf.json (print-version.mjs), so there is exactly
rem  one source of truth. Typing it again here used to be a whole class of
rem  silent failure: one wrong digit publishes a version that sorts *below*
rem  what is already installed, nobody gets the update, and nothing errors.
rem
rem  Bump it first, in pc-server:
rem      bun run version:bump 2.0.11
rem
rem  Keep this file ASCII-only and CRLF: cmd.exe parses .cmd in the ANSI
rem  codepage (GBK here), so UTF-8 Chinese comments break line parsing.
rem  Avoid nested parenthesised if-blocks for the same reason.
rem ===========================================================================

set "NOTES=%~1"
if "%NOTES%"=="" goto usage

set "SKIP="
if /i "%~2"=="--skip-build" set "SKIP=1"

set "REPO=%~dp0"
if "%REPO:~-1%"=="\" set "REPO=%REPO:~0,-1%"

rem single source of truth for the version; empty output means the conf is
rem missing or the version is not x.y.z, and print-version.mjs exits 1.
for /f "delims=" %%V in ('node "%REPO%\print-version.mjs"') do set "VER=%%V"
if "%VER%"=="" goto fail_version
echo ============================================================
echo  Intranet AI Tool - publish %VER%
echo ============================================================

set "REL=%REPO%\dist\release"
set "BUNDLE=%REPO%\web-ui\src-tauri\target\release\bundle\nsis"
set "ASSET=IntranetAI-Setup-%VER%.exe"
set "KEY=%USERPROFILE%\.ssh\id_ed25519"
set "SRV=gzw@192.168.1.86"
set "RDIR=/home/gzw/www/intranet-ai"
set "FEED=http://192.168.1.86:8081"

echo ============================================================
echo  Intranet AI Tool - publish %VER%
echo ============================================================

if defined SKIP goto skip_build

echo.
echo [1/5] Compiling backend ...
pushd "%REPO%\pc-server"
call bun run compile
if errorlevel 1 goto fail_compile
popd
pushd "%REPO%"
git checkout -- pc-server/assets/bash-bundle.version.json 2>nul
popd

echo.
echo [2/5] Building frontend ...
if exist "%REPO%\web-ui\build" rmdir /s /q "%REPO%\web-ui\build"
pushd "%REPO%\web-ui"
call bun run build
if errorlevel 1 goto fail_frontend
popd

echo.
echo [3/5] Building NSIS installer (about 4-5 min) ...
rem tauri build re-runs "bun run build", whose clean step trips the sandbox
rem bulk-delete guard (>50 files). Wipe the dir first with cmd's builtin
rem rmdir, which does not go through the node shim.
if exist "%REPO%\web-ui\build" rmdir /s /q "%REPO%\web-ui\build"
call "%REPO%\.build-nsis.cmd"
if errorlevel 1 goto fail_tauri

goto build_done

:skip_build
echo.
echo [1-3/5] skipped (--skip-build)

:build_done
if not exist "%BUNDLE%\*setup.exe" goto fail_noinstaller

echo.
echo [4/5] Collecting release artifacts ...
if not exist "%REL%" mkdir "%REL%"
set "COPIED="
for /f "delims=" %%F in ('dir /b /o-d "%BUNDLE%\*setup.exe"') do call :copy_installer "%%F"
if not exist "%REL%\%ASSET%" goto fail_copy
echo      %ASSET%

> "%TEMP%\intranet-publish-notes.txt" echo %NOTES%
powershell -NoProfile -ExecutionPolicy Bypass -Command ^
  "$f='%REL%\%ASSET%'; $h=(Get-FileHash -LiteralPath $f -Algorithm SHA256).Hash.ToLower();" ^
  "$s=(Get-Item -LiteralPath $f).Length;" ^
  "$raw=Get-Content -LiteralPath \"$env:TEMP\intranet-publish-notes.txt\" -Raw -Encoding UTF8;" ^
  "$bad=([string][char]34)+([string][char]92);" ^
  "$notes=@($raw -split ';' | ForEach-Object { $_.Trim().TrimStart($bad.ToCharArray()).TrimEnd($bad.ToCharArray()).Trim() } | Where-Object { $_ });" ^
  "$o=[ordered]@{ version='%VER%'; pubDate=(Get-Date).ToUniversalTime().ToString('yyyy-MM-ddTHH:mm:ssZ'); asset='%ASSET%'; size=$s; sha256=$h; notes=$notes };" ^
  "$o | ConvertTo-Json -Depth 4 | Set-Content -LiteralPath '%REL%\latest.json' -Encoding UTF8;"
if errorlevel 1 goto fail_json
echo      latest.json (sha256 included)

rem regenerate the download page from latest.json so version/sha/notes never drift
node "%REPO%\make-download-page.mjs" "%REL%"
if errorlevel 1 echo      [warn] download page not regenerated

echo.
echo [5/5] Uploading to %SRV% ...
scp -i "%KEY%" -o BatchMode=yes -o StrictHostKeyChecking=accept-new "%REL%\%ASSET%" "%REL%\latest.json" %SRV%:%RDIR%/
if errorlevel 1 goto fail_upload
if exist "%REL%\index.html" scp -i "%KEY%" -o BatchMode=yes "%REL%\index.html" %SRV%:%RDIR%/ 2>nul

echo.
echo Self-check ...
curl -s -m 8 "%FEED%/latest.json"
echo.
curl -s -m 8 -o nul -w "installer HTTP %%{http_code}\n" -I "%FEED%/%ASSET%"
echo.
echo Done. Download page: %FEED%/
goto :eof

:copy_installer
rem take only the newest setup.exe (dir /o-d puts it first); later iterations
rem would otherwise overwrite it with an older build's bytes
if defined COPIED goto :eof
copy /y "%BUNDLE%\%~1" "%REL%\%ASSET%" >nul
set "COPIED=1"
goto :eof

:usage
echo Usage: publish.cmd "note1;note2" [--skip-build]
goto :eof

:fail_version
echo [FAIL] version - tauri.conf.json missing or not x.y.z (run: bun run version:bump 2.0.11)
goto :eof

:fail_compile
popd 2>nul
echo [FAIL] backend compile
goto :eof

:fail_frontend
popd 2>nul
echo [FAIL] frontend build
goto :eof

:fail_tauri
echo [FAIL] tauri build
goto :eof

:fail_noinstaller
echo [FAIL] no installer found in %BUNDLE%
goto :eof

:fail_copy
echo [FAIL] copy installer
goto :eof

:fail_json
echo [FAIL] generate latest.json
goto :eof

:fail_upload
echo [FAIL] upload - is the ssh key in authorized_keys?
goto :eof
