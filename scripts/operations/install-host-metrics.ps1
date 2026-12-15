<#
.SYNOPSIS
Install a current-user, hidden Scriptarr metrics task without a service or extra container.
.PARAMETER ConfigurationPath
Existing private JSON configuration; its token is never passed on the task command line.
#>
[CmdletBinding()]
param([Parameter(Mandatory)][string]$ConfigurationPath)
$ErrorActionPreference='Stop'
$configurationFile = (Resolve-Path -LiteralPath $ConfigurationPath).Path
$configuration = Get-Content -LiteralPath $configurationFile -Raw | ConvertFrom-Json
if ($configuration.hostId -notmatch '^[A-Za-z0-9_-]{1,100}$') { throw 'Invalid metrics host identity.' }
$folder = Split-Path -Parent $configurationFile
if ((Split-Path -Leaf $folder) -ne 'host-metrics') { throw 'Use a dedicated host-metrics directory for private configuration.' }
$destination = Join-Path $folder 'host-metrics.ps1'
$source = Join-Path $PSScriptRoot 'host-metrics.ps1'
if ($source -ne $destination) { Copy-Item -LiteralPath $source -Destination $destination }
$identity = [Security.Principal.WindowsIdentity]::GetCurrent()
$directoryInfo = [IO.DirectoryInfo]::new($folder)
$directoryAcl = [IO.FileSystemAclExtensions]::GetAccessControl($directoryInfo,[Security.AccessControl.AccessControlSections]::Access)
$directoryAcl.SetAccessRuleProtection($true,$false)
foreach ($rule in $directoryAcl.GetAccessRules($true,$true,[Security.Principal.SecurityIdentifier])) { $directoryAcl.RemoveAccessRuleSpecific($rule) }
foreach ($sid in @($identity.User,[Security.Principal.SecurityIdentifier]::new('S-1-5-18'))) { $directoryAcl.AddAccessRule([Security.AccessControl.FileSystemAccessRule]::new($sid,'FullControl','ContainerInherit,ObjectInherit','None','Allow')) }
[IO.FileSystemAclExtensions]::SetAccessControl($directoryInfo,$directoryAcl)
foreach ($privateFile in @($configurationFile,$destination)) {
  $fileInfo = [IO.FileInfo]::new($privateFile)
  $acl = [IO.FileSystemAclExtensions]::GetAccessControl($fileInfo,[Security.AccessControl.AccessControlSections]::Access)
  $acl.SetAccessRuleProtection($true,$false)
  foreach ($rule in $acl.GetAccessRules($true,$true,[Security.Principal.SecurityIdentifier])) { $acl.RemoveAccessRuleSpecific($rule) }
  foreach ($sid in @($identity.User,[Security.Principal.SecurityIdentifier]::new('S-1-5-18'))) { $acl.AddAccessRule([Security.AccessControl.FileSystemAccessRule]::new($sid,'FullControl','Allow')) }
  [IO.FileSystemAclExtensions]::SetAccessControl($fileInfo,$acl)
}
$pwsh = (Get-Command pwsh -ErrorAction Stop).Source
$arguments = '-NoProfile -NonInteractive -WindowStyle Hidden -File "' + $destination + '" -ConfigurationPath "' + $configurationFile + '"'
$action = New-ScheduledTaskAction -Execute $pwsh -Argument $arguments
$principal = New-ScheduledTaskPrincipal -UserId $identity.Name -LogonType Interactive -RunLevel Limited
$settings = New-ScheduledTaskSettingsSet -StartWhenAvailable -RestartCount 3 -RestartInterval (New-TimeSpan -Minutes 1) -ExecutionTimeLimit ([TimeSpan]::Zero) -MultipleInstances IgnoreNew -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries
$task = New-ScheduledTask -Action $action -Trigger (New-ScheduledTaskTrigger -AtLogOn -User $identity.Name) -Principal $principal -Settings $settings
$name='Scriptarr Host Metrics - ' + $configuration.hostId
if (Get-ScheduledTask -TaskName $name -ErrorAction SilentlyContinue) {
  Stop-ScheduledTask -TaskName $name
  $stopDeadline = [DateTime]::UtcNow.AddSeconds(30)
  while ((Get-ScheduledTask -TaskName $name).State -eq 'Running' -and [DateTime]::UtcNow -lt $stopDeadline) { Start-Sleep -Milliseconds 250 }
  if ((Get-ScheduledTask -TaskName $name).State -eq 'Running') { throw 'Previous metrics helper did not stop.' }
}
Register-ScheduledTask -TaskName $name -InputObject $task -Force | Out-Null
Start-ScheduledTask -TaskName $name
[pscustomobject]@{installed=$true;task=$name;hostId=$configuration.hostId;extraContainers=0}
