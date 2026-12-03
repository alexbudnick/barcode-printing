# AFFOG native DYMO print pilot. Run only on SHIPPING-PC under its normal Windows user.
# Windows PowerShell 5.1; no administrator rights, printer sharing changes, or browser required.
[CmdletBinding()]
param(
  [string]$Server = 'https://barcode-printing-production.up.railway.app',
  [string]$PrinterName = 'DYMO LabelWriter 450 Turbo',
  [switch]$Configure,
  [switch]$CheckOnly,
  [switch]$TestPrint,
  [switch]$CompileOnly,
  [string]$RenderPreviewPath,
  [string]$PreviewBarcodePath
)
$ErrorActionPreference = 'Stop'
$Server = $Server.TrimEnd('/')
$uri = [Uri]$Server
if ($uri.Scheme -ne 'https' -or $uri.AbsolutePath -ne '/' -or $uri.Query -or $uri.UserInfo) {
  throw 'Use the HTTPS origin of the approved AFFOG label application.'
}
[Net.ServicePointManager]::SecurityProtocol = [Net.SecurityProtocolType]::Tls12
Add-Type -AssemblyName System.Drawing
if (-not ('AffogNativeLabel' -as [type])) {
Add-Type -ReferencedAssemblies 'System.Drawing' -TypeDefinition @'
using System;
using System.Drawing;
using System.Drawing.Drawing2D;
using System.Drawing.Printing;
using System.Drawing.Text;
using System.IO;

public static class AffogNativeLabel {
    private static PrintDocument Document(string printer) {
        PrintDocument d = new PrintDocument();
        d.PrinterSettings.PrinterName = printer;
        if (!d.PrinterSettings.IsValid) { d.Dispose(); throw new InvalidOperationException("Printer not found: " + printer); }
        PaperSize selected = null;
        foreach (PaperSize p in d.PrinterSettings.PaperSizes) {
            int shortSide = Math.Min(p.Width,p.Height), longSide = Math.Max(p.Width,p.Height);
            if (shortSide < 107 || shortSide > 115 || longSide < 347 || longSide > 353) continue;
            if (selected == null) selected = p;
            if (p.PaperName.IndexOf("30252",StringComparison.OrdinalIgnoreCase)>=0) { selected=p; break; }
        }
        if (selected==null) { d.Dispose(); throw new InvalidOperationException("The driver has no 30252 (1.1 x 3.5 inch) paper size. No print attempted."); }
        d.DefaultPageSettings.PaperSize=selected;
        d.DefaultPageSettings.Landscape=selected.Width<selected.Height;
        d.DefaultPageSettings.Margins=new Margins(0,0,0,0);
        d.OriginAtMargins=false;
        d.PrinterSettings.Copies=1;
        d.PrintController=new StandardPrintController();
        d.DefaultPageSettings.Color=false;
        return d;
    }

    public static string Check(string printer) {
        using (PrintDocument d=Document(printer)) {
            PageSettings p=d.DefaultPageSettings;
            return String.Format("{0}; {1}; page {2} x {3} / 100 inch; printable area {4}; landscape={5}",printer,p.PaperSize.PaperName,p.Bounds.Width,p.Bounds.Height,p.PrintableArea,p.Landscape);
        }
    }

    private static void Text(Graphics g,string value,Font font,RectangleF rect,bool right) {
        if (String.IsNullOrEmpty(value)) return;
        using(StringFormat sf=new StringFormat(StringFormat.GenericTypographic)) {
            sf.FormatFlags=StringFormatFlags.NoWrap;
            sf.Trimming=StringTrimming.EllipsisCharacter;
            sf.Alignment=right?StringAlignment.Far:StringAlignment.Near;
            sf.LineAlignment=StringAlignment.Center;
            g.DrawString(value,font,Brushes.Black,rect,sf);
        }
    }
    // BWIP-JS scale=4 creates four source pixels per module.
    // Draw bars as black rectangles at whole printer-dot widths, not resampled images.
    private static void Barcode(Graphics g,Bitmap image,RectangleF area) {
        if(image.Width<=0 || image.Width%4!=0) throw new InvalidOperationException("Unexpected barcode module width.");
        int modules=image.Width/4;
        int dotPerModule=(int)Math.Floor(area.Width*g.DpiX/(modules+20));
        if(dotPerModule<2) throw new InvalidOperationException("Barcode too long for the physical label; no print attempted.");
        float unit=dotPerModule/g.DpiX;
        float x=(float)(Math.Round((area.X+(area.Width-modules*unit)/2)*g.DpiX)/g.DpiX);
        int start=-1;
        int y=image.Height/2;
        for(int m=0;m<=modules;m++){
            Color pixel=m<modules?image.GetPixel(m*4+2,y):Color.Transparent;
            bool black=m<modules && pixel.A>127 && pixel.R<128 && pixel.G<128 && pixel.B<128;
            if(black && start<0) start=m;
            if(!black && start>=0) {g.FillRectangle(Brushes.Black,x+start*unit,area.Y,(m-start)*unit,area.Height);start=-1;}
        }
    }

    // World coordinates in physical inches on both screen and printer Graphics.
    private static void DrawLabel(Graphics g,RectangleF area,string sku,string name,string location,string serial,Bitmap image) {
        g.SmoothingMode=SmoothingMode.None;
        g.TextRenderingHint=TextRenderingHint.SingleBitPerPixelGridFit;
        float top=area.Height*0.23f, bottom=area.Height*0.23f;
        float gap=0.02f;
        using(Font title=new Font("Arial",10.6f,FontStyle.Bold,GraphicsUnit.Point))
        using(Font skuFont=new Font("Arial",10.4f,FontStyle.Bold,GraphicsUnit.Point))
        using(Font meta=new Font("Arial",9.0f,FontStyle.Bold,GraphicsUnit.Point)) {
            float locWidth=String.IsNullOrEmpty(location)?0:Math.Min(0.75f,area.Width*0.25f);
            Text(g,String.IsNullOrEmpty(name)?sku:name,title,new RectangleF(area.X,area.Y,area.Width-locWidth-(locWidth>0?gap:0),top),false);
            if(locWidth>0)Text(g,location,meta,new RectangleF(area.Right-locWidth,area.Y,locWidth,top),true);
            float barWidth=Math.Min(1.8f,area.Width-0.14f);
            Barcode(g,image,new RectangleF(area.X+(area.Width-barWidth)/2,area.Y+top+gap,barWidth,area.Height-top-bottom-gap*2));
            float serialWidth=String.IsNullOrEmpty(serial)?0:Math.Min(1.33f,area.Width*0.46f);
            Text(g,sku,skuFont,new RectangleF(area.X,area.Bottom-bottom,area.Width-serialWidth-(serialWidth>0?gap:0),bottom),false);
            if(serialWidth>0)Text(g,"SN: "+serial,meta,new RectangleF(area.Right-serialWidth,area.Bottom-bottom,serialWidth,bottom),true);
        }
    }

    public static void Preview(string output,string barcode) {
        using(MemoryStream stream=new MemoryStream(Convert.FromBase64String(barcode)))
        using(Bitmap bars=new Bitmap(stream))
        using(Bitmap canvas=new Bitmap(1050,327)) {
            canvas.SetResolution(300,300);
            using(Graphics g=Graphics.FromImage(canvas)) {
                g.PageUnit=GraphicsUnit.Inch;
                g.Clear(Color.White);
                DrawLabel(g,new RectangleF(0.08f,0.08f,3.30f,0.93f),"C11192614","Fender MIJ Precision Bass","D3A","P026916",bars);
            }
            canvas.Save(output,System.Drawing.Imaging.ImageFormat.Png);
        }
    }

    public static void Print(string printer,string sku,string name,string location,string serial,string barcode) {
        using(PrintDocument d=Document(printer))
        using(MemoryStream stream=new MemoryStream(Convert.FromBase64String(barcode)))
        using(Bitmap image=new Bitmap(stream)) {
            d.DocumentName="AFFOG label "+sku;
            bool rendered=false;
            d.PrintPage += delegate(object sender,PrintPageEventArgs e) {
                e.HasMorePages=false;
                Graphics g=e.Graphics;
                g.PageUnit=GraphicsUnit.Inch; // physical units, independent of printer DPI
                RectangleF physical=e.PageSettings.PrintableArea;
                if(e.PageBounds.Width<340 || e.PageBounds.Width>360 || e.PageBounds.Height<103 || e.PageBounds.Height>120 ||
                    physical.Width<285 || physical.Width>360 || physical.Height<70 || physical.Height>120)
                    throw new InvalidOperationException("Unexpected driver page dimensions. Check 30252 paper selection.");
                // With OriginAtMargins=false the printer Graphics origin is its printable area.
                // Honor the actual driver clip rectangle, not a browser's page margins.
                RectangleF area=new RectangleF(0,0,physical.Width/100f,physical.Height/100f);
                RectangleF visible=g.VisibleClipBounds;
                if(visible.Width>0 && visible.Height>0) area=RectangleF.Intersect(area,visible);
                area.Inflate(-0.05f,-0.04f);
                if(area.Width<2.70f || area.Height<0.60f) throw new InvalidOperationException("Driver printable area is too small.");
                DrawLabel(g,area,sku,name,location,serial,image);
                rendered=true;
            };
            d.Print();
            if(!rendered)throw new InvalidOperationException("Windows did not render a label.");
        }
    }
}
'@
}
if ($CompileOnly) { Write-Host 'Native renderer compiled successfully.'; return }
if ($RenderPreviewPath) {
  if (-not $PreviewBarcodePath) { throw 'Provide -PreviewBarcodePath with a scale=4 Code128 PNG.' }
  $barcode=[Convert]::ToBase64String([IO.File]::ReadAllBytes((Resolve-Path -LiteralPath $PreviewBarcodePath).Path))
  [AffogNativeLabel]::Preview([IO.Path]::GetFullPath($RenderPreviewPath),$barcode)
  Write-Host "Native preview generated: $RenderPreviewPath (no printer required)."
  return
}
Write-Host ([AffogNativeLabel]::Check($PrinterName))
if ($CheckOnly) { return }

if ($TestPrint) {
  # This test is local and deliberately does not enqueue a cloud job.
  # Reuse the same BWIP scale=4 barcode returned by the pilot's test endpoint.
  $test = Invoke-RestMethod -Uri "$Server/direct/test-barcode" -TimeoutSec 15 -UseBasicParsing
  [AffogNativeLabel]::Print($PrinterName,'AFFOG-TEST','Fender MIJ Precision Bass','TEST','P026916',[string]$test.barcode)
  Write-Host 'One test job submitted to Windows. Inspect and scan the physical label.'
  return
}

$dir=Join-Path $env:LOCALAPPDATA 'AFFOG-DirectPrint'
$tokenFile=Join-Path $dir 'agent-token.dpapi'
if ($Configure -or -not (Test-Path $tokenFile)) {
  if (-not $Configure) { throw 'Run once with -Configure to enter the private agent key.' }
  New-Item -ItemType Directory -Path $dir -Force | Out-Null
  $secret=Read-Host 'Enter the private Railway DIRECT_PRINT_AGENT_KEY (not the browser authorization code)' -AsSecureString
  if ($secret.Length -lt 32) { throw 'Agent key must have at least 32 characters.' }
  $secret | ConvertFrom-SecureString | Set-Content -LiteralPath $tokenFile -Encoding ASCII
  $secret.Dispose()
}
$secret=Get-Content -LiteralPath $tokenFile | ConvertTo-SecureString
$ptr=[Runtime.InteropServices.Marshal]::SecureStringToBSTR($secret)
try { $token=[Runtime.InteropServices.Marshal]::PtrToStringBSTR($ptr) }
finally { [Runtime.InteropServices.Marshal]::ZeroFreeBSTR($ptr); $secret.Dispose() }
$headers=@{Authorization="Bearer $token"}
$mutex=New-Object System.Threading.Mutex($false,'Local\AFFOG.DirectPrintAgent')
$locked=$false
try {
  try { $locked=$mutex.WaitOne(0) } catch [System.Threading.AbandonedMutexException] { $locked=$true }
  if (-not $locked) { throw 'An AFFOG print agent is already running in this Windows session.' }
  Write-Host "Connected agent target: $Server. Ctrl+C stops this pilot."
  while ($true) {
    try {
      $reply=Invoke-RestMethod -Uri "$Server/direct/agent/claim" -Method Post -Headers $headers -TimeoutSec 12 -UseBasicParsing
      if ($null -eq $reply.job) { Start-Sleep -Seconds 2; continue }
      $job=$reply.job
      $ok=$false
      $detail='Windows did not confirm print submission.'
      try {
        [AffogNativeLabel]::Print($PrinterName,[string]$job.sku,[string]$job.name,[string]$job.location,[string]$job.serial,[string]$job.barcode)
        $ok=$true
        $detail='Submitted to the Windows spooler; physical print not independently verified.'
      } catch {
        $detail='Windows print submission failed or was interrupted. Check the printer before retrying.'
        Write-Warning $_.Exception.Message
      }
      # Retry only the acknowledgment, never the physical print.
      $ack=@{ok=$ok;detail=$detail} | ConvertTo-Json -Compress
      $sent=$false
      for($i=0;$i -lt 3 -and -not $sent;$i++){
        try {
          Invoke-RestMethod -Uri "$Server/direct/agent/jobs/$($job.id)/result" -Method Post -Headers $headers -ContentType 'application/json' -Body $ack -TimeoutSec 12 -UseBasicParsing | Out-Null
          $sent=$true
        } catch { Start-Sleep -Seconds 2 }
      }
      if(-not $sent){Write-Warning 'Acknowledgment lost. The job will not be printed again automatically.'}
    } catch {
      Write-Warning ('Print service communication failed: '+$_.Exception.Message)
      Start-Sleep -Seconds 5
    }
  }
} finally {
  if($locked){$mutex.ReleaseMutex()}
  $mutex.Dispose()
}
