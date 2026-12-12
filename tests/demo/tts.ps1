# Speaks every line of narration.json with a Windows voice (no download, no network).
# Writes test-results/demo-voice/NN.wav and demo-voice/index.json ({ caption title: { file, ms } }),
# which the walkthrough reads so each caption stays up until its line has been spoken.
$ErrorActionPreference = 'Stop'
$root = Resolve-Path (Join-Path $PSScriptRoot '..\..')
$cfg = Get-Content (Join-Path $PSScriptRoot 'narration.json') -Raw -Encoding UTF8 | ConvertFrom-Json
$out = Join-Path $root 'test-results\demo-voice'
New-Item -ItemType Directory -Force $out | Out-Null

Add-Type -AssemblyName System.Runtime.WindowsRuntime
$null = [Windows.Media.SpeechSynthesis.SpeechSynthesizer, Windows.Media.SpeechSynthesis, ContentType = WindowsRuntime]
$null = [Windows.Storage.Streams.DataReader, Windows.Storage.Streams, ContentType = WindowsRuntime]
$asTask = [System.WindowsRuntimeSystemExtensions].GetMethods() | Where-Object {
  $_.Name -eq 'AsTask' -and $_.GetParameters().Count -eq 1 -and $_.GetParameters()[0].ParameterType.Name -eq 'IAsyncOperation`1'
} | Select-Object -First 1
function Wait-Op($op, [Type]$t) { $task = $asTask.MakeGenericMethod($t).Invoke($null, @($op)); $task.Wait(-1) | Out-Null; $task.Result }

$synth = New-Object Windows.Media.SpeechSynthesis.SpeechSynthesizer
$synth.Voice = [Windows.Media.SpeechSynthesis.SpeechSynthesizer]::AllVoices | Where-Object { $_.DisplayName -like "*$($cfg.voice)*" } | Select-Object -First 1
if (-not $synth.Voice) { throw "Voice '$($cfg.voice)' is not installed" }
$synth.Options.SpeakingRate = [double]$cfg.rate

$index = [ordered]@{}
$i = 0
foreach ($p in $cfg.lines.PSObject.Properties) {
  $i++
  $stream = Wait-Op ($synth.SynthesizeTextToStreamAsync($p.Value)) ([Windows.Media.SpeechSynthesis.SpeechSynthesisStream])
  $reader = New-Object Windows.Storage.Streams.DataReader($stream.GetInputStreamAt(0))
  $n = [uint32]$stream.Size
  $null = Wait-Op ($reader.LoadAsync($n)) ([uint32])
  $bytes = New-Object byte[] $n
  $reader.ReadBytes($bytes)
  $file = '{0:D2}.wav' -f $i
  [IO.File]::WriteAllBytes((Join-Path $out $file), $bytes)
  # Duration = data chunk size / byte rate (byte rate sits at offset 28 of a WAV header).
  $byteRate = [BitConverter]::ToUInt32($bytes, 28)
  $pos = 12; $dataLen = 0
  while ($pos -lt $bytes.Length - 8) {
    $id = [Text.Encoding]::ASCII.GetString($bytes, $pos, 4); $len = [BitConverter]::ToUInt32($bytes, $pos + 4)
    if ($id -eq 'data') { $dataLen = $len; break }
    $pos += 8 + $len
  }
  $index[$p.Name] = @{ file = $file; ms = [int](1000 * $dataLen / $byteRate) }
}
$index | ConvertTo-Json | Set-Content (Join-Path $out 'index.json') -Encoding UTF8
"$i lines spoken with $($synth.Voice.DisplayName) -> $out"
