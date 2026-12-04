# Draws Sloth's icon: a rounded dark square with a white S. Writes build/icon.png (512) and build/tray.png (32).
Add-Type -AssemblyName System.Drawing
$out = Join-Path (Split-Path $PSScriptRoot -Parent) 'build'
New-Item -ItemType Directory -Force $out | Out-Null

function New-Icon([int]$size, [string]$file) {
  $bmp = New-Object System.Drawing.Bitmap $size, $size
  $g = [System.Drawing.Graphics]::FromImage($bmp)
  $g.SmoothingMode = 'AntiAlias'
  $g.TextRenderingHint = 'AntiAliasGridFit'
  $g.Clear([System.Drawing.Color]::Transparent)
  $r = [int]($size * 0.22)
  $d = $r * 2
  $e = $size - $d - 1
  $path = New-Object System.Drawing.Drawing2D.GraphicsPath
  $path.AddArc(0, 0, $d, $d, 180, 90)
  $path.AddArc($e, 0, $d, $d, 270, 90)
  $path.AddArc($e, $e, $d, $d, 0, 90)
  $path.AddArc(0, $e, $d, $d, 90, 90)
  $path.CloseFigure()
  $g.FillPath((New-Object System.Drawing.SolidBrush ([System.Drawing.Color]::FromArgb(255, 24, 24, 27))), $path)
  $font = New-Object System.Drawing.Font 'Segoe UI', ($size * 0.56), ([System.Drawing.FontStyle]::Bold), ([System.Drawing.GraphicsUnit]::Pixel)
  $fmt = New-Object System.Drawing.StringFormat
  $fmt.Alignment = 'Center'
  $fmt.LineAlignment = 'Center'
  $box = New-Object System.Drawing.RectangleF 0, ($size * 0.02), $size, $size
  $g.DrawString('S', $font, [System.Drawing.Brushes]::White, $box, $fmt)
  $g.Dispose()
  $bmp.Save($file, [System.Drawing.Imaging.ImageFormat]::Png)
  $bmp.Dispose()
}

New-Icon 512 (Join-Path $out 'icon.png')
New-Icon 32 (Join-Path $out 'tray.png')
Write-Output "icons written to $out"
