#Requires -Version 7.0

<#
.SYNOPSIS
    Processes all subdirectories by running download.cmd in each folder sequentially.

.DESCRIPTION
    This script navigates through all subdirectories in the specified path (or current directory),
    runs download.cmd in each folder, and logs output to both console and individual log files.
    Creates comprehensive statistics and a common log file with timing information.

.PARAMETER Path
    The root directory to search for subfolders. Defaults to current directory.

.PARAMETER DownloadScript
    Name of the script to run in each folder. Defaults to "download.cmd".

.PARAMETER CommonLog
    Path to the common log file. Defaults to "process_log.txt" in the root directory.

.EXAMPLE
    .\folder_processor.ps1 -Path "C:\Projects"

.EXAMPLE
    .\folder_processor.ps1 -DownloadScript "setup.cmd"

.EXAMPLE
    .\folder_processor.ps1 -CommonLog "C:\Logs\folder_processing.log"
#>

param(
    [Parameter(Mandatory = $false)]
    [string]$Path = ".",

    [Parameter(Mandatory = $false)]
    [string]$DownloadScript = "download.cmd",

    [Parameter(Mandatory = $false)]
    [string]$CommonLog = ""
)

# Function to write colored output
function Write-ColoredMessage {
    param(
        [string]$Message,
        [string]$Color = "White"
    )

    # Convert string color names to ConsoleColor enum values
    try {
        $consoleColor = [System.ConsoleColor]::$Color
        Write-Host $Message -ForegroundColor $consoleColor
    }
    catch {
        # Fallback to default color if conversion fails
        Write-Host $Message
    }
}

# Function to write to common log file
function Write-CommonLog {
    param(
        [string]$Message,
        [string]$LogFile
    )
    $timestamp = Get-Date -Format "yyyy-MM-dd HH:mm:ss"
    $logMessage = "[$timestamp] $Message"
    $logMessage | Out-File -FilePath $LogFile -Append -Encoding UTF8
    Write-ColoredMessage $Message -Color Gray
}

# Function to format TimeSpan to hh:mm:ss format
function Format-Duration {
    param(
        [TimeSpan]$TimeSpan
    )
    $hours = $TimeSpan.Hours.ToString("00")
    $minutes = $TimeSpan.Minutes.ToString("00")
    $seconds = $TimeSpan.Seconds.ToString("00")
    return "$hours`:$minutes`:$seconds"
}

# Statistics tracking variables
$scriptStartTime = Get-Date
$foldersProcessed = 0
$foldersSkipped = 0
$skippedFolders = @()
$foldersFailed = 0
$failedFolders = @()
$totalDuration = $null

# Validate input path
if (-not (Test-Path -Path $Path -PathType Container)) {
    Write-Error "Path '$Path' does not exist or is not a directory."
    exit 1
}

# Set default common log file if not specified (after path validation)
if ([string]::IsNullOrEmpty($CommonLog)) {
    $resolvedPath = Resolve-Path -Path $Path
    $CommonLog = Join-Path -Path $resolvedPath -ChildPath "process_log.txt"
} else {
    # For custom log paths, ensure directory exists
    $logDirectory = Split-Path -Path $CommonLog -Parent
    if ($logDirectory -and -not (Test-Path -Path $logDirectory -PathType Container)) {
        try {
            New-Item -Path $logDirectory -ItemType Directory -Force | Out-Null
        } catch {
            Write-Error "Failed to create log directory '$logDirectory': $($_.Exception.Message)"
            exit 1
        }
    }
}

# Get all subdirectories
try {
    $subdirectories = Get-ChildItem -Path $Path -Directory -ErrorAction Stop
} catch {
    Write-Error "Failed to enumerate directories in '$Path': $($_.Exception.Message)"
    exit 1
}

if ($subdirectories.Count -eq 0) {
    Write-ColoredMessage "No subdirectories found in '$Path'." "Yellow"
    exit 0
}

Write-ColoredMessage "Found $($subdirectories.Count) subdirectories. Starting processing..." "Green"
Write-ColoredMessage "Root path: $(Resolve-Path -Path $Path)" "Cyan"
Write-ColoredMessage "Common log file: $CommonLog" "Cyan"

# Initialize common log file
Write-CommonLog "=== FOLDER PROCESSING STARTED ===" $CommonLog
Write-CommonLog "Root directory: $(Resolve-Path -Path $Path)" $CommonLog
Write-CommonLog "Script to execute: $DownloadScript" $CommonLog
Write-CommonLog "Total folders found: $($subdirectories.Count)" $CommonLog
Write-CommonLog "Processing started at: $(Get-Date -Format 'yyyy-MM-dd HH:mm:ss')" $CommonLog

# Store current location to restore later
$currentLocation = Get-Location

foreach ($directory in $subdirectories) {
    $folderName = $directory.Name
    $logFile = Join-Path -Path $directory.FullName -ChildPath "$folderName.log"
    $folderStartTime = Get-Date

    Write-ColoredMessage "`n=========================================" "Magenta"
    Write-ColoredMessage "Processing folder: $folderName" "Magenta"
    Write-ColoredMessage "Log file: $logFile" "Magenta"
    Write-ColoredMessage "=========================================" "Magenta"

    # Log folder processing start in common log
    Write-CommonLog "=== Processing folder: $folderName ===" $CommonLog
    Write-CommonLog "Started at: $(Get-Date -Format 'yyyy-MM-dd HH:mm:ss')" $CommonLog

    try {
        # Navigate to the directory
        Set-Location -Path $directory.FullName -ErrorAction Stop

        # Check if download script exists
        $scriptPath = Join-Path -Path $directory.FullName -ChildPath $DownloadScript
        if (-not (Test-Path -Path $scriptPath -PathType Leaf)) {
            $skippedFolders += $folderName
            $foldersSkipped++
            Write-ColoredMessage "Warning: '$DownloadScript' not found in '$folderName'. Skipping." "Yellow"
            Write-CommonLog "SKIPPED: $DownloadScript not found in folder '$folderName'" $CommonLog
            continue
        }

        Write-ColoredMessage "Executing: $DownloadScript" "Cyan"
        Write-Host "----------------------------------------" -ForegroundColor ([System.ConsoleColor]::Gray)

        # Execute the script and capture output in real-time
        $startTime = Get-Date
        $logFile = Join-Path -Path $directory.FullName -ChildPath "$folderName.log"

        try {
            # Create wrapper script that will Tee output to both console and file
            $wrapperScript = @"
@echo off
call "$scriptPath" 2>&1
exit /b %ERRORLEVEL%
"@
            $wrapperPath = Join-Path -Path $directory.FullName -ChildPath "_temp_wrapper.cmd"
            $wrapperScript | Out-File -FilePath $wrapperPath -Encoding ASCII -Force

            # Array to collect all output for logging
            $outputData = [System.Collections.ArrayList]::new()

            # Use cmd with /c to run and capture output in real-time
            $allOutput = & cmd.exe /c $wrapperPath 2>&1 | ForEach-Object {
                $line = $_.ToString()
                
                # Display with color formatting in real-time
                if ($line -match '^(\[([^\]]+)\])(.*)$') {
                    # Brackets in Magenta, rest in White
                    Write-Host $matches[1] -NoNewline -ForegroundColor ([System.ConsoleColor]::Magenta)
                    Write-Host $matches[3] -ForegroundColor ([System.ConsoleColor]::White)
                } else {
                    # No brackets, display in White
                    Write-Host $line -ForegroundColor ([System.ConsoleColor]::White)
                }
                
                # Collect for logging
                $line
            }

            # Clean up wrapper script
            if (Test-Path $wrapperPath) {
                Remove-Item -Path $wrapperPath -Force -ErrorAction SilentlyContinue
            }

            # Capture exit code
            $exitCode = $LASTEXITCODE

            # Write collected output to log file
            $allOutput | Out-File -FilePath $logFile -Encoding UTF8 -Force

            $endTime = Get-Date
            $duration = $endTime - $startTime

            Write-Host "----------------------------------------" -ForegroundColor ([System.ConsoleColor]::Gray)

            # Check if the command was successful
            $exitSuccess = $exitCode -eq 0

            if ($exitSuccess) {
                $foldersProcessed++
                Write-ColoredMessage "✓ $DownloadScript completed successfully in folder '$folderName' (Duration: $(Format-Duration $duration))" "Green"
                Write-CommonLog "SUCCESS: $DownloadScript completed in folder '$folderName' (Duration: $(Format-Duration $duration))" $CommonLog
            } else {
                $foldersFailed++
                $failedFolders += $folderName
                Write-ColoredMessage "✗ $DownloadScript failed in folder '$folderName' with exit code $exitCode (Duration: $(Format-Duration $duration))" "Red"
                Write-CommonLog "FAILED: $DownloadScript failed in folder '$folderName' with exit code $exitCode (Duration: $(Format-Duration $duration))" $CommonLog
            }

        } catch {
            $endTime = Get-Date
            $duration = $endTime - $startTime
            Write-Host "----------------------------------------" -ForegroundColor ([System.ConsoleColor]::Gray)
            $foldersFailed++
            $failedFolders += $folderName
            Write-ColoredMessage "✗ Exception occurred while running $DownloadScript in folder '$folderName': $($_.Exception.Message) (Duration: $(Format-Duration $duration))" "Red"
            Write-CommonLog "EXCEPTION: Error in folder '$folderName' - $($_.Exception.Message) (Duration: $(Format-Duration $duration))" $CommonLog
            $LASTEXITCODE = 1
        }

    } catch {
        Write-ColoredMessage "Error processing folder '$folderName': $($_.Exception.Message)" "Red"
        Write-ColoredMessage "Skipping to next folder..." "Yellow"
    }
}

# Restore original location
Set-Location -Path $currentLocation

# Calculate final statistics
$scriptEndTime = Get-Date
$totalDuration = $scriptEndTime - $scriptStartTime

# Finalize common log file
Write-CommonLog "=== FOLDER PROCESSING COMPLETED ===" $CommonLog
Write-CommonLog "Completed at: $(Get-Date -Format 'yyyy-MM-dd HH:mm:ss')" $CommonLog
Write-CommonLog "Total execution time: $(Format-Duration $totalDuration)" $CommonLog

# Display comprehensive statistics
Write-ColoredMessage "`n" + ("=" * 60) "Cyan"
Write-ColoredMessage "           FOLDER PROCESSING STATISTICS" "Cyan"
Write-ColoredMessage ("=" * 60) "Cyan"

Write-ColoredMessage "📊 General Summary:" "White"
Write-ColoredMessage "   • Total folders found: $($subdirectories.Count)" "White"
Write-ColoredMessage "   • Folders processed successfully: $foldersProcessed" "Green"
Write-ColoredMessage "   • Folders skipped (no script): $foldersSkipped" "Yellow"
Write-ColoredMessage "   • Folders failed: $foldersFailed" "Red"
Write-ColoredMessage "   • Total execution time: $(Format-Duration $totalDuration)" "Cyan"

if ($skippedFolders.Count -gt 0) {
    Write-ColoredMessage "`n⚠️  Skipped Folders:" "Yellow"
    foreach ($folder in $skippedFolders) {
        Write-ColoredMessage "   • $folder" "Yellow"
    }
}

if ($failedFolders.Count -gt 0) {
    Write-ColoredMessage "`n❌ Failed Folders:" "Red"
    foreach ($folder in $failedFolders) {
        Write-ColoredMessage "   • $folder" "Red"
    }
}

Write-ColoredMessage "`n✅ Processing completed!" "Green"
Write-ColoredMessage ("=" * 60) "Cyan"

# Final common log entries
Write-CommonLog "=== FINAL STATISTICS ===" $CommonLog
Write-CommonLog "Folders processed successfully: $foldersProcessed" $CommonLog
Write-CommonLog "Folders skipped: $foldersSkipped" $CommonLog
Write-CommonLog "Folders failed: $foldersFailed" $CommonLog
Write-CommonLog "Total execution time: $(Format-Duration $totalDuration)" $CommonLog

if ($skippedFolders.Count -gt 0) {
    Write-CommonLog "Skipped folders: $($skippedFolders -join ', ')" $CommonLog
}

if ($failedFolders.Count -gt 0) {
    Write-CommonLog "Failed folders: $($failedFolders -join ', ')" $CommonLog
}
