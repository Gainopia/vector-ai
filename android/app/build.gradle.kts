plugins {
    id("com.android.application")
}

val appVersion = providers.gradleProperty("appVersion").getOrElse("1.1.3")
val prepareWebAssets = tasks.register<Copy>("prepareWebAssets") {
    from("../../wwwroot") {
        exclude("index.html")
    }
    from("../../wwwroot/index.html") {
        filter { line: String -> line.replace("__VERSION__", appVersion) }
    }
    into(layout.buildDirectory.dir("generated/webAssets"))
    filteringCharset = "UTF-8"
}

android {
    namespace = "com.gainopia.vectorai"
    compileSdk = 35

    defaultConfig {
        applicationId = "com.gainopia.vectorai"
        minSdk = 26
        targetSdk = 35
        versionCode = 1
        versionName = appVersion
    }

    sourceSets.getByName("main").assets.srcDir(layout.buildDirectory.dir("generated/webAssets"))
}

tasks.named("preBuild").configure {
    dependsOn(prepareWebAssets)
}

dependencies {
    implementation("androidx.webkit:webkit:1.13.0")
}
