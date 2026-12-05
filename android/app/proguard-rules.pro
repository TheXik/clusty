# kotlinx.serialization: keep the generated serializers of the wire models.
-keepattributes *Annotation*, InnerClasses
-keepclassmembers class dev.clusty.app.** {
    *** Companion;
    kotlinx.serialization.KSerializer serializer(...);
}
-keep,includedescriptorclasses class dev.clusty.app.**$$serializer { *; }
# BouncyCastle lightweight API is used directly, R8 keeps what is referenced.
-dontwarn org.bouncycastle.**
-dontwarn org.slf4j.**
