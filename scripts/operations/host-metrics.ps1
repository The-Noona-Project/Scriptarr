<#
.SYNOPSIS
Send only numeric Windows resource counters to the assigned Scriptarr host-metrics endpoint.
.PARAMETER ConfigurationPath
Protected JSON containing hostId, baseUrl, token, caFile, workerContainer and logFile.
#>
[CmdletBinding()]
param([Parameter(Mandatory)][string]$ConfigurationPath)
$ErrorActionPreference = 'Stop'
if ($PSVersionTable.PSVersion.Major -lt 7) { throw 'PowerShell 7 is required for private-CA verification.' }
$configuration = Get-Content -LiteralPath $ConfigurationPath -Raw | ConvertFrom-Json
if ($configuration.hostId -notmatch '^[A-Za-z0-9_-]{1,100}$') { throw 'Invalid metrics host identity.' }
if ($configuration.workerContainer -notmatch '^[A-Za-z0-9][A-Za-z0-9_.-]{0,254}$') { throw 'Invalid managed worker container name.' }
$origin = [Uri]$configuration.baseUrl
if ($origin.Scheme -ne 'https' -or $origin.AbsolutePath -ne '/' -or $origin.UserInfo -or $origin.Query -or $origin.Fragment) { throw 'Metrics require an HTTPS broker origin.' }
$endpoint = [Uri]($configuration.baseUrl.TrimEnd('/') + '/api/internal/raven-ingest/telemetry')
$mutex = [Threading.Mutex]::new($false, 'Local\ScriptarrHostMetrics-' + $configuration.hostId)
if (-not $mutex.WaitOne(0)) { $mutex.Dispose(); exit 0 }
$handler = [Net.Http.HttpClientHandler]::new()
$handler.AllowAutoRedirect = $false
$trustedRoot = [Security.Cryptography.X509Certificates.X509Certificate2]::CreateFromPem([IO.File]::ReadAllText($configuration.caFile))
# Certificate validation runs on an HTTP thread without a PowerShell runspace.
if (-not ('ScriptarrMetricsTrust' -as [type])) {
  Add-Type -TypeDefinition @'
using System.Net.Http;
using System.Net.Security;
using System.Security.Cryptography.X509Certificates;
public static class ScriptarrMetricsTrust {
  public static System.Func<HttpRequestMessage,X509Certificate2,X509Chain,SslPolicyErrors,bool> Validator(X509Certificate2 root) {
    return (request, certificate, supplied, errors) => {
      if(certificate == null || (errors & SslPolicyErrors.RemoteCertificateNameMismatch) != 0 || (errors & SslPolicyErrors.RemoteCertificateNotAvailable) != 0) return false;
      using(var chain = new X509Chain()) {
        chain.ChainPolicy.TrustMode = X509ChainTrustMode.CustomRootTrust;
        chain.ChainPolicy.CustomTrustStore.Add(root);
        chain.ChainPolicy.RevocationMode = X509RevocationMode.NoCheck;
        return chain.Build(certificate);
      }
    };
  }
}
'@
}
$handler.ServerCertificateCustomValidationCallback = [ScriptarrMetricsTrust]::Validator($trustedRoot)
$client = [Net.Http.HttpClient]::new($handler)
$client.Timeout = [TimeSpan]::FromSeconds(10)
$client.DefaultRequestHeaders.Authorization = [Net.Http.Headers.AuthenticationHeaderValue]::new('Bearer', $configuration.token)
$bootId = [Guid]::NewGuid().ToString()
$sequence = 0
try {
  while ($true) {
    try {
      $counters = (Get-Counter -Counter '\Processor(_Total)\% Processor Time','\Memory\Available MBytes','\PhysicalDisk(_Total)\% Disk Time' -SampleInterval 1 -MaxSamples 2).CounterSamples
      $cpu = ($counters | Where-Object Path -Like '*\processor(_total)\% processor time' | Measure-Object CookedValue -Average).Average
      $available = ($counters | Where-Object Path -Like '*\memory\available mbytes' | Select-Object -Last 1).CookedValue
      $disk = ($counters | Where-Object Path -Like '*\physicaldisk(_total)\% disk time' | Measure-Object CookedValue -Average).Average
      if ($null -eq $cpu -or $null -eq $available -or $null -eq $disk) { throw 'System counters unavailable.' }
      $metrics = @{ cpuPercent=[Math]::Clamp([double]$cpu,0,100); availableMemoryBytes=[long]($available * 1MB); diskBusyPercent=[Math]::Clamp([double]$disk,0,100) }
      if ($configuration.workerContainer) {
        $stats = & docker stats --no-stream --format '{{json .}}' $configuration.workerContainer 2>$null
        if ($LASTEXITCODE -ne 0) { throw 'Worker counters unavailable.' }
        $memoryPercent = [double]::Parse(($stats | ConvertFrom-Json).MemPerc.TrimEnd('%'), [Globalization.CultureInfo]::InvariantCulture); $metrics.workerMemoryRatio = $memoryPercent / 100
      }
      $sequence++
      if ($configuration.aiGpuCounters -eq $true) {
        try {
          $sample = & nvidia-smi --id=0 --query-gpu=utilization.gpu,memory.free --format=csv,noheader,nounits 2>$null
          if ($LASTEXITCODE -eq 0 -and $sample -match '^\s*(\d+)\s*,\s*(\d+)\s*$') {
            $metrics.gpuPercent = [int]$Matches[1]
            $metrics.gpuFreeMiB = [int]$Matches[2]
          }
        } catch { Write-Verbose 'GPU measurements unavailable.' }
      }
      $body = @{hostId=$configuration.hostId;bootId=$bootId;sequence=$sequence;sampledAt=[DateTime]::UtcNow.ToString('o');metrics=$metrics} | ConvertTo-Json -Compress
      $content = [Net.Http.StringContent]::new($body, [Text.Encoding]::UTF8, 'application/json')
      try { $response = $client.PostAsync($endpoint,$content).GetAwaiter().GetResult(); try { if (-not $response.IsSuccessStatusCode) { throw 'Metrics delivery unavailable.' } } finally { $response.Dispose() } } finally { $content.Dispose() }
    } catch {
      if ($configuration.logFile) {
        if ((Test-Path -LiteralPath $configuration.logFile) -and (Get-Item -LiteralPath $configuration.logFile).Length -gt 1MB) { Clear-Content -LiteralPath $configuration.logFile }
        Add-Content -LiteralPath $configuration.logFile -Value ([DateTime]::UtcNow.ToString('o') + ' metrics sample or delivery unavailable')
      }
    }
    Start-Sleep -Seconds 28
  }
} finally { $client.Dispose(); $trustedRoot.Dispose(); $mutex.ReleaseMutex(); $mutex.Dispose() }
