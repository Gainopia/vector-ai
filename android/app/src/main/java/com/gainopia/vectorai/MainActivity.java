package com.gainopia.vectorai;

import android.app.Activity;
import android.content.Intent;
import android.net.Uri;
import android.os.Bundle;
import android.webkit.JavascriptInterface;
import android.webkit.ValueCallback;
import android.webkit.WebChromeClient;
import android.webkit.WebResourceRequest;
import android.webkit.WebSettings;
import android.webkit.WebView;
import android.widget.Toast;

import androidx.webkit.ServiceWorkerClientCompat;
import androidx.webkit.ServiceWorkerControllerCompat;
import androidx.webkit.WebViewAssetLoader;
import androidx.webkit.WebViewClientCompat;

import java.io.OutputStream;
import java.util.Base64;

public final class MainActivity extends Activity {
    private static final int OPEN_FILE = 1;
    private static final int SAVE_FILE = 2;
    private WebView webView;
    private ValueCallback<Uri[]> fileChooser;
    private byte[] pendingDownload;
    private String pendingFileName;

    @Override
    protected void onCreate(Bundle state) {
        super.onCreate(state);

        WebViewAssetLoader assetLoader = new WebViewAssetLoader.Builder()
                .addPathHandler("/assets/", new WebViewAssetLoader.AssetsPathHandler(this))
                .build();
        WebView.setWebContentsDebuggingEnabled(false);
        ServiceWorkerControllerCompat.getInstance().setServiceWorkerClient(new ServiceWorkerClientCompat() {
            @Override
            public android.webkit.WebResourceResponse shouldInterceptRequest(WebResourceRequest request) {
                return assetLoader.shouldInterceptRequest(request.getUrl());
            }
        });

        webView = new WebView(this);
        WebSettings settings = webView.getSettings();
        settings.setJavaScriptEnabled(true);
        settings.setDomStorageEnabled(true);
        settings.setAllowFileAccess(false);
        settings.setAllowContentAccess(true);
        webView.addJavascriptInterface(new DownloadBridge(), "VectorAiNative");
        webView.setWebViewClient(new WebViewClientCompat() {
            @Override
            public android.webkit.WebResourceResponse shouldInterceptRequest(WebView view, WebResourceRequest request) {
                return assetLoader.shouldInterceptRequest(request.getUrl());
            }

            @Override
            public boolean shouldOverrideUrlLoading(WebView view, WebResourceRequest request) {
                Uri url = request.getUrl();
                if ("https".equals(url.getScheme()) && "appassets.androidplatform.net".equals(url.getHost())
                        && url.getPath().startsWith("/assets/")) return false;
                if (!"https".equals(url.getScheme()) && !"http".equals(url.getScheme())) return true;
                try {
                    startActivity(new Intent(Intent.ACTION_VIEW, url));
                } catch (android.content.ActivityNotFoundException ignored) {
                    Toast.makeText(MainActivity.this, "No app can open this link.", Toast.LENGTH_SHORT).show();
                }
                return true;
            }
        });
        webView.setWebChromeClient(new WebChromeClient() {
            @Override
            public boolean onShowFileChooser(WebView view, ValueCallback<Uri[]> callback, FileChooserParams params) {
                if (fileChooser != null) fileChooser.onReceiveValue(null);
                fileChooser = callback;
                Intent intent = new Intent(Intent.ACTION_OPEN_DOCUMENT);
                intent.addCategory(Intent.CATEGORY_OPENABLE);
                intent.setType("*/*");
                intent.putExtra(Intent.EXTRA_ALLOW_MULTIPLE, true);
                startActivityForResult(intent, OPEN_FILE);
                return true;
            }

            @Override
            public void onProgressChanged(WebView view, int progress) {
                if (progress == 100) injectDownloadBridge();
            }
        });

        setContentView(webView);
        webView.loadUrl("https://appassets.androidplatform.net/assets/index.html");
    }

    private void injectDownloadBridge() {
        webView.evaluateJavascript(
                "(function(){if(window.__vectorAiDownloadBridge)return;window.__vectorAiDownloadBridge=true;" +
                "const click=HTMLAnchorElement.prototype.click;" +
                "HTMLAnchorElement.prototype.click=function(){" +
                "if(!this.hasAttribute('download')||!this.href.startsWith('blob:'))return click.call(this);" +
                "const name=this.download||'vector-ai-export';fetch(this.href).then(r=>r.blob()).then(blob=>{" +
                "const reader=new FileReader();reader.onload=()=>VectorAiNative.saveFile(name,reader.result.split(',')[1]);" +
                "reader.readAsDataURL(blob);});};})();",
                null);
    }

    @Override
    protected void onActivityResult(int requestCode, int resultCode, Intent data) {
        super.onActivityResult(requestCode, resultCode, data);
        if (requestCode == OPEN_FILE && fileChooser != null) {
            Uri[] results = null;
            if (resultCode == RESULT_OK && data != null) {
                if (data.getClipData() != null) {
                    int count = data.getClipData().getItemCount();
                    results = new Uri[count];
                    for (int i = 0; i < count; i++) results[i] = data.getClipData().getItemAt(i).getUri();
                } else if (data.getData() != null) {
                    results = new Uri[] { data.getData() };
                }
            }
            fileChooser.onReceiveValue(results);
            fileChooser = null;
        } else if (requestCode == SAVE_FILE) {
            if (resultCode == RESULT_OK && data != null && pendingDownload != null) {
                try (OutputStream output = getContentResolver().openOutputStream(data.getData())) {
                    if (output == null) throw new IllegalStateException("Could not open the selected file.");
                    output.write(pendingDownload);
                    Toast.makeText(this, "Saved " + pendingFileName, Toast.LENGTH_SHORT).show();
                } catch (Exception error) {
                    Toast.makeText(this, "Could not save the export.", Toast.LENGTH_LONG).show();
                }
            }
            pendingDownload = null;
            pendingFileName = null;
        }
    }

    @Override
    public void onBackPressed() {
        if (webView.canGoBack()) webView.goBack();
        else super.onBackPressed();
    }

    private final class DownloadBridge {
        @JavascriptInterface
        public void saveFile(String name, String base64) {
            try {
                pendingFileName = name.replaceAll("[/\\\\]", "_");
                pendingDownload = Base64.getDecoder().decode(base64);
                runOnUiThread(() -> {
                    Intent intent = new Intent(Intent.ACTION_CREATE_DOCUMENT);
                    intent.addCategory(Intent.CATEGORY_OPENABLE);
                    intent.setType(mimeType(pendingFileName));
                    intent.putExtra(Intent.EXTRA_TITLE, pendingFileName);
                    startActivityForResult(intent, SAVE_FILE);
                });
            } catch (IllegalArgumentException error) {
                runOnUiThread(() -> Toast.makeText(MainActivity.this, "Could not prepare the export.", Toast.LENGTH_LONG).show());
            }
        }
    }

    private static String mimeType(String name) {
        String lower = name.toLowerCase();
        if (lower.endsWith(".svg")) return "image/svg+xml";
        if (lower.endsWith(".png")) return "image/png";
        if (lower.endsWith(".jpg") || lower.endsWith(".jpeg")) return "image/jpeg";
        if (lower.endsWith(".pdf")) return "application/pdf";
        if (lower.endsWith(".ai") || lower.endsWith(".eps")) return "application/postscript";
        if (lower.endsWith(".dxf")) return "application/dxf";
        return "application/octet-stream";
    }
}
