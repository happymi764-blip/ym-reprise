using System;
using System.IO;
using System.Text;
using System.Drawing;
using System.Collections.Generic;
using System.Net;
using System.Net.Http;
using System.Net.Http.Headers;
using System.Text.RegularExpressions;
using System.Threading;
using System.Threading.Tasks;
using System.Web.Script.Serialization;
using System.Windows.Forms;
using Microsoft.Web.WebView2.Core;
using Microsoft.Web.WebView2.WinForms;
[assembly: System.Reflection.AssemblyVersion("0.4.0.0")]
[assembly: System.Reflection.AssemblyTitle("Reprise")]

internal static class Program {
    [STAThread]
    static void Main() {
        using (var mutex = new Mutex(true, @"Local\YMReprise-v1", out bool first)) {
            if (!first) { MessageBox.Show("Reprise уже запущен. Открой его на панели задач."); return; }
            Application.EnableVisualStyles();
            Application.SetCompatibleTextRenderingDefault(false);
            Application.Run(new RepriseWindow());
        }
    }
}

internal sealed class RepriseWindow : Form {
    const string Local = "https://app.reprise.invalid/index.html";
    const string Music = "https://music.yandex.ru/";
    readonly WebView2 ui = new WebView2 { Dock=DockStyle.Fill };
    readonly WebView2 music = new WebView2 { Dock=DockStyle.Fill };
    readonly Panel bar = new Panel { Dock=DockStyle.Top,Height=52,BackColor=Color.FromArgb(29,30,35),Visible=false };
    readonly Label address = new Label { Dock=DockStyle.Fill,ForeColor=Color.White,TextAlign=ContentAlignment.MiddleLeft,AutoEllipsis=true };
    readonly JavaScriptSerializer json = new JavaScriptSerializer { MaxJsonLength=45000000, RecursionLimit=50 };
    readonly Dictionary<string,int> pending=new Dictionary<string,int>();
    const int MaxAudio=96*1024*1024;
    MemoryStream staged;
    string bridge;
    bool ready;
    static readonly HttpClient upload = new HttpClient(new HttpClientHandler { AllowAutoRedirect=false, UseCookies=false, UseDefaultCredentials=false })
        { Timeout=TimeSpan.FromSeconds(160), MaxResponseContentBufferSize=1048576 };
    public RepriseWindow() {
        Text="Reprise   /   Версии треков";
        StartPosition=FormStartPosition.CenterScreen;
        AutoScaleMode=AutoScaleMode.Dpi;
        ClientSize=new Size(1090,760);
        MinimumSize=new Size(820,610);
        Icon=Icon.ExtractAssociatedIcon(Application.ExecutablePath);
        Font=new Font("Segoe UI",10f);
        BackColor=Color.FromArgb(21,22,25);
        var back=new Button { Text="←   Вернуться в Reprise",Dock=DockStyle.Left,Width=218,BackColor=Color.FromArgb(201,252,113),FlatStyle=FlatStyle.Flat };
        back.Click+=(s,e)=>{ ui.BringToFront(); bar.Visible=false; ui.Focus(); ui.CoreWebView2.PostWebMessageAsJson("{\"event\":\"return\"}"); };
        bar.Controls.Add(address);bar.Controls.Add(back);
        var content=new Panel { Dock=DockStyle.Fill };
        content.Controls.Add(music);content.Controls.Add(ui);
        Controls.Add(content); Controls.Add(bar); ui.BringToFront();
        Shown+=Start;
    }
    static bool IsMusic(string url) {
        return Uri.TryCreate(url,UriKind.Absolute,out var u) && u.Scheme=="https" && u.Host=="music.yandex.ru" && u.IsDefaultPort;
    }
    static bool AllowedPage(string url) {
        if (!Uri.TryCreate(url,UriKind.Absolute,out var u) || u.Scheme!="https" || !u.IsDefaultPort || u.UserInfo.Length>0) return false;
        return Regex.IsMatch(u.IdnHost,@"^(?:(?:music|passport|id|oauth|auth|sso|smartcaptcha|yandexid|plus|captcha)\.)?yandex\.(ru|com|kz|by|uz)$") || u.IdnHost=="ya.ru";
    }
    async void Start(object sender, EventArgs args) {
        try {
            ServicePointManager.SecurityProtocol=SecurityProtocolType.SystemDefault;
            var root=Path.Combine(AppDomain.CurrentDomain.BaseDirectory,"app");
            if(!File.Exists(Path.Combine(root,"index.html"))) throw new FileNotFoundException();
            bridge=File.ReadAllText(Path.Combine(root,"music.js"),Encoding.UTF8);
            var data=Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.LocalApplicationData),"Reprise","Profile");
            var env=await CoreWebView2Environment.CreateAsync(null,data);
            await ui.EnsureCoreWebView2Async(env);
            await music.EnsureCoreWebView2Async(env);
            var m=music.CoreWebView2;
            var a=ui.CoreWebView2;
            foreach(var w in new[]{a,m}) {
                w.Settings.AreHostObjectsAllowed=false;
                w.Settings.IsPasswordAutosaveEnabled=false;
                w.Settings.IsGeneralAutofillEnabled=false;
                w.Settings.AreDevToolsEnabled=false;
                w.Settings.AreBrowserAcceleratorKeysEnabled=false;
                w.Settings.AreDefaultContextMenusEnabled=false;
                w.DownloadStarting+=(s,e)=>e.Cancel=true;
            }

            m.SourceChanged+=(s,e)=>address.Text="     "+(Uri.TryCreate(m.Source,UriKind.Absolute,out var u)?u.GetLeftPart(UriPartial.Authority):"");
            m.NavigationStarting+=(s,e)=>{if (!AllowedPage(e.Uri)) {e.Cancel=true;return;} ready=false;};
            m.DOMContentLoaded+=(s,e)=>ready=IsMusic(m.Source);
            m.NavigationCompleted+=(s,e)=>{
                ready=e.IsSuccess && IsMusic(m.Source);
                if (a.Source==Local) a.PostWebMessageAsJson("{\"event\":\"loaded\"}");
            };
            m.NewWindowRequested+=(s,e)=>{e.Handled=true;if(AllowedPage(e.Uri)) m.Navigate(e.Uri);};
            m.WebMessageReceived+=ReceiveMusic;
            a.SetVirtualHostNameToFolderMapping("app.reprise.invalid",root,CoreWebView2HostResourceAccessKind.Deny);
            a.NavigationStarting+=(s,e)=>e.Cancel=e.Uri!=Local;
            a.NewWindowRequested+=(s,e)=>e.Handled=true;
            a.WebMessageReceived+=ReceiveUi;
            a.Navigate(Local);
            m.Navigate(Music);
        } catch (WebView2RuntimeNotFoundException) {
            MessageBox.Show("Для работы нужен Microsoft Edge WebView2 Runtime. Ссылка на установщик Microsoft есть в инструкции.","Reprise");
            Close();
        } catch(Exception ex) {
            MessageBox.Show("Не удалось открыть Reprise. Извлеки все файлы из ZIP в одну папку. Проверь WebView2 Runtime.\n"+ex.GetType().Name,"Reprise");
            Close();
        }
    }
    void ShowSite(string url) {
        if(url!=null) music.CoreWebView2.Navigate(url);
        bar.Visible=true;music.BringToFront();music.Focus();
    }
    void Reply(object value) {
        if(!IsDisposed && ui.CoreWebView2.Source==Local) ui.CoreWebView2.PostWebMessageAsJson(json.Serialize(value));
    }
    // The web page cannot initiate native operations. Only replies to outstanding requests are routed.
    void ReceiveMusic(object sender,CoreWebView2WebMessageReceivedEventArgs e) {
        if(!IsMusic(e.Source) || !IsMusic(music.CoreWebView2.Source))return;
        try {
            var raw=e.TryGetWebMessageAsString();
            if(raw.Length<34 || raw[32]!=':')return;
            string ticket=raw.Substring(0,32);
            if(!pending.TryGetValue(ticket,out int id))return;
            pending.Remove(ticket);
            if(ui.CoreWebView2.Source==Local && raw[33]=='{')
                ui.CoreWebView2.PostWebMessageAsJson("{\"id\":"+id+",\"reply\":"+raw.Substring(33)+"}");
        } catch { /* Non-Reprise page messages are ignored. */ }
    }
    static bool ValidRequest(string path,string verb) {
        if(verb=="GET")return Regex.IsMatch(path,@"\A(?:account/status|artists/\d+/tracks\?page=[0-7]&page-size=100|tracks/\d+/full-info|albums/\d+/with-tracks|users/\d+/likes/tracks|users/\d+/playlists/(?:list|\d+\?richTracks=(?:true|false)&_t=\d+)|tracks\?track-ids=[0-9a-fA-F,\-]+|search\?text=[a-zA-Z0-9_.%*+\-]*&type=(?:track|album)&page=[01]&nocorrect=true)\z");
        return verb=="POST" && Regex.IsMatch(path,@"\A(?:tracks|users/\d+/playlists/(?:create|\d{4,}/change-relative)|loader/upload-url\?uid=\d+&playlist-id=\d+%3A\d{4,}&path=[a-zA-Z0-9_.%*+\-]+|ugc/tracks/[a-fA-F0-9\-]{36}/change)\z");
    }
    bool savingReport;
    // A WebView event handler must return before opening a modal Windows dialog.
    void SaveReport(int id,string report) {
        try {
            using(var picker=new SaveFileDialog {
                FileName="Reprise-log-"+DateTime.Now.ToString("yyyyMMdd-HHmmss")+".json",
                Filter="Отчёт Reprise (*.json)|*.json",DefaultExt="json",
                Title="Сохранить диагностический лог Reprise",RestoreDirectory=true,
                AddExtension=true,OverwritePrompt=true,CheckPathExists=true
            }) {
                if(picker.ShowDialog(this)!=DialogResult.OK){Reply(new{id,saved=false});return;}
                if(!String.Equals(Path.GetExtension(picker.FileName),".json",StringComparison.OrdinalIgnoreCase))
                    throw new InvalidDataException();
                File.WriteAllText(picker.FileName,report,new UTF8Encoding(false));
                Reply(new{id,saved=true});
            }
        } catch(Exception) {
            Reply(new{id,error="Не удалось сохранить лог. Выбери папку с правом записи и расширение .json."});
        } finally {savingReport=false;}
    }
    async void ReceiveUi(object sender,CoreWebView2WebMessageReceivedEventArgs e) {
        if(e.Source!=Local || ui.CoreWebView2.Source!=Local)return;
        int id=0;
        try {
            var msg=json.Deserialize<Dictionary<string,object>>(e.WebMessageAsJson);
            id=(int)msg["id"];
            var op=(string)msg["op"];
            switch(op) {
                case "saveLog":
                    var report=(string)msg["report"];
                    if(savingReport || report.Length>1024*1024)throw new InvalidDataException();
                    var doc=json.Deserialize<Dictionary<string,object>>(report);
                    if((int)doc["schema"]!=1 || (string)doc["app"]!="Reprise")throw new InvalidDataException();
                    savingReport=true;
                    BeginInvoke(new Action(()=>SaveReport(id,report)));
                    break;
                case "login":
                    ShowSite(ready?null:Music); Reply(new{id});break;
                case "open":
                    var key=(string)msg["uuid"];
                    if(!Regex.IsMatch(key,@"\A(?:[a-z]{1,5}\.)?[0-9a-fA-F\-]{36}\z")) throw new ArgumentException();
                    ShowSite(Music+"playlists/"+key);Reply(new{id});break;
                case "music":
                    var q=(Dictionary<string,object>)msg["q"];
                    if(((string)q["path"]).EndsWith("/change-relative")) {
                        var body=(Dictionary<string,object>)q["body"];
                        var patches=json.Deserialize<Dictionary<string,object>[]>((string)body["diff"]);
                        if(patches.Length!=1 || (string)patches[0]["op"]!="insert") throw new ArgumentException();
                    }
                    if(!ValidRequest((string)q["path"],(string)q["method"])) throw new ArgumentException();
                    if(!ready || !IsMusic(music.CoreWebView2.Source)){Reply(new{id,status=401});return;}
                    string ticket=Guid.NewGuid().ToString("N");
                    pending.Add(ticket,id);
                    string js="(()=>{\n"+bridge+"\nif(location.origin!=='https://music.yandex.ru')return;"+
                        "requestMusic("+json.Serialize(q)+").catch(()=>({status:0})).then(r=>"+
                        "window.chrome.webview.postMessage('"+ticket+":'+JSON.stringify(r)));})()";
                    await music.CoreWebView2.ExecuteScriptAsync(js);
                    await Task.Delay(48000);
                    if(pending.Remove(ticket))Reply(new{id,status=0});
                    break;
                case "part":
                    int offset=(int)msg["offset"];
                    var part=Convert.FromBase64String((string)msg["base64"]);
                    if(offset==0){staged?.Dispose();staged=new MemoryStream();}
                    if(staged==null || staged.Length!=offset || part.Length==0 || part.Length>1048576 ||
                       staged.Length+part.Length>MaxAudio) throw new InvalidDataException();
                    staged.Write(part,0,part.Length);
                    Reply(new{id});break;
                case "discard":
                    staged?.Dispose();staged=null;
                    Reply(new{id});break;
                case "upload":
                    if(staged==null || staged.Length!=(int)msg["length"]) throw new InvalidDataException();
                    var stream=staged;staged=null;
                    using(stream) await UploadFile((string)msg["address"],(string)msg["name"],stream);
                    Reply(new{id});break;
                default:throw new ArgumentException();
            }
        } catch (Exception) {
            Reply(new{id,error="Операция не завершена. Проверь подключение, формат данных и доступ к Яндексу."});
        }
    }
    static async Task UploadFile(string target,string name,MemoryStream data) {
        var u=new Uri(target,UriKind.Absolute);
        if (u.Scheme!="https" || !(u.IsDefaultPort || u.Port==8443) || !u.IdnHost.EndsWith(".music.yandex.ru",StringComparison.Ordinal) ||
           !u.AbsolutePath.StartsWith("/upload-target/",StringComparison.Ordinal) || u.UserInfo.Length!=0 ||
           data.Length>MaxAudio || data.Length<256 || name.Length>150 || name.IndexOfAny(Path.GetInvalidFileNameChars())>=0)
            throw new ArgumentException();
        var bytes=data.GetBuffer();
        bool flac=bytes[0]==102 && bytes[1]==76 && bytes[2]==97 && bytes[3]==67;
        bool mp3=bytes[0]==73 && bytes[1]==68 && bytes[2]==51 || bytes[0]==255 && (bytes[1]&224)==224;
        if(!(flac && name.EndsWith(".flac",StringComparison.OrdinalIgnoreCase) ||
             mp3 && name.EndsWith(".mp3",StringComparison.OrdinalIgnoreCase))) throw new InvalidDataException();
        using(var form=new MultipartFormDataContent()) {
            var file=new ByteArrayContent(bytes,0,(int)data.Length);
            file.Headers.ContentType=new MediaTypeHeaderValue(flac?"audio/flac":"audio/mpeg");
            form.Add(file,"file",name);
            using(var result=await upload.PostAsync(u,form)) result.EnsureSuccessStatusCode();
        }
    }
}
