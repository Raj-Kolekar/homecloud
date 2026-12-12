# Records the HomeCloud walkthrough with narration and music:
#   powershell -ExecutionPolicy Bypass -File tests/demo/make-video.ps1 [-Out ..\demo\HomeCloud-demo.mp4]
# Needs: npx playwright install msedge ffmpeg (once) and pip install --user imageio-ffmpeg (full FFmpeg for audio).
# Steps: speak narration.json with a Windows voice -> record (retried if the screen capture stalls) -> mix to MP4.
param([string]$Out = (Join-Path $PSScriptRoot '..\..\..\demo\HomeCloud-demo.mp4'))
$ErrorActionPreference = 'Stop'
$root = Resolve-Path (Join-Path $PSScriptRoot '..\..')
Set-Location $root
& (Join-Path $PSScriptRoot 'tts.ps1')
$video = 'test-results/demo/walkthrough-HomeCloud-walkthrough/video.webm'
foreach ($try in 1..3) {
  npx playwright test -c tests/demo/playwright.demo.config.ts
  if ($LASTEXITCODE -ne 0) { throw 'The walkthrough failed; see the Playwright output above.' }
  python tests/demo/mix.py --check $video
  if ($LASTEXITCODE -eq 0) { break }
  if ($try -eq 3) { throw 'The screen capture stalled 3 times in a row; try again.' }
  "Recording stalled; trying again ($($try + 1) of 3)"
}
python tests/demo/mix.py $video $Out
if ($LASTEXITCODE -ne 0) { throw 'Mixing failed.' }
