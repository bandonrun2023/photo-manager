# 生成带 GPS(WGS84) EXIF 的测试 JPEG：python3 test/make-images.py 输出目录
import sys, os, random, piexif
from PIL import Image, ImageDraw
out = sys.argv[1]; os.makedirs(out, exist_ok=True)
cities = [("北京",39.9042,116.4074),("上海",31.2304,121.4737),("广州",23.1291,113.2644),("成都",30.5728,104.0668)]
def dms(v): v=abs(v); d=int(v); m=int((v-d)*60); s=round(((v-d)*60-m)*60*100); return ((d,1),(m,1),(s,100))
random.seed(1); n=0
for ci,(c,lat,lng) in enumerate(cities):
    for i in range(14 if ci<2 else 6):
        la,ln=lat+random.uniform(-.01,.01),lng+random.uniform(-.01,.01)
        im=Image.new("RGB",(640,480),(random.randint(40,220),random.randint(40,220),random.randint(40,220)))
        ImageDraw.Draw(im).text((20,20),f"{c} {i}",fill="white")
        ex={"0th":{piexif.ImageIFD.Make:b"TestCam",piexif.ImageIFD.Model:b"X1"},
            "Exif":{piexif.ExifIFD.DateTimeOriginal:f"2026:05:{i+1:02d} 10:20:30".encode()},
            "GPS":{piexif.GPSIFD.GPSLatitudeRef:b"N",piexif.GPSIFD.GPSLatitude:dms(la),piexif.GPSIFD.GPSLongitudeRef:b"E",piexif.GPSIFD.GPSLongitude:dms(ln)}}
        im.save(os.path.join(out,f"IMG_{c}_{i:03d}.jpg"),exif=piexif.dump(ex)); n+=1
Image.new("RGB",(300,200),"gray").save(os.path.join(out,"NOGPS_001.jpg")); n+=1
print(n,"images")
