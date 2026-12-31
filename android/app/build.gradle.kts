plugins {
    id("com.android.application")
}

android {
    namespace = "io.github.bradara.bgmtts"
    compileSdk = 36

    defaultConfig {
        applicationId = "io.github.bradara.bgmtts"
        minSdk = 26
        targetSdk = 36
        versionCode = 6
        versionName = "0.4.10"
    }

    // one APK per ABI: onnxruntime alone is 26-45 MB per ABI
    splits {
        abi {
            isEnable = true
            reset()
            include("arm64-v8a", "armeabi-v7a", "x86_64")
            isUniversalApk = false
        }
    }

    // compressed in the APK (extracted on install): a much smaller download
    packaging { jniLibs { useLegacyPackaging = true } }

    // release key from ~/.gradle/gradle.properties (BGMTTS_STORE_FILE, _STORE_PASSWORD, _KEY_ALIAS, _KEY_PASSWORD);
    // without it the release APK is signed with the debug key (installs, but is not the published app)
    val storeFile = providers.gradleProperty("BGMTTS_STORE_FILE").orNull
    signingConfigs {
        if (storeFile != null) create("release") {
            this.storeFile = file(storeFile)
            storePassword = providers.gradleProperty("BGMTTS_STORE_PASSWORD").get()
            keyAlias = providers.gradleProperty("BGMTTS_KEY_ALIAS").get()
            keyPassword = providers.gradleProperty("BGMTTS_KEY_PASSWORD").get()
        }
    }

    buildTypes {
        release {
            isMinifyEnabled = false // onnxruntime and QuickJS are reached through JNI
            signingConfig = signingConfigs.findByName("release") ?: signingConfigs.getByName("debug")
        }
    }

    compileOptions {
        sourceCompatibility = JavaVersion.VERSION_17
        targetCompatibility = JavaVersion.VERSION_17
    }

    // the models are read whole into memory; stored uncompressed they are not inflated on every start
    androidResources { noCompress += listOf("onnx", "tsv", "txt", "json", "js") }
}

dependencies {
    implementation("com.microsoft.onnxruntime:onnxruntime-android:1.32.0")
    implementation("wang.harlon.quickjs:wrapper-android:3.2.3")
    testImplementation("junit:junit:4.13.2")
}
