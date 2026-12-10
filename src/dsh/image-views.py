"""Bounded local crops. No file paths, network, metadata exports, or image uploads."""
import base64, io, json, sys, warnings
from PIL import Image, ImageOps
Image.MAX_IMAGE_PIXELS = 20_000_000
warnings.simplefilter('error', Image.DecompressionBombWarning)
try:
    raw=sys.stdin.buffer.read(12*1024*1024+1)
    if len(raw)>12*1024*1024: raise ValueError('input-limit')
    request=json.loads(raw);data=base64.b64decode(request['data'],validate=True)
    if len(data)>8*1024*1024: raise ValueError('input-limit')
    image=Image.open(io.BytesIO(data))
    if image.width*image.height>20_000_000: raise ValueError('pixel-limit')
    image.seek(0);image=ImageOps.exif_transpose(image).convert('RGB');w,h=image.size
    count=max(0,min(4,int(request.get('count',4))))
    if max(w,h)<1200 or count==0: boxes=[]
    elif h>w*1.25:
        height=min(h,max(w,int(h*.42)));boxes=[('top',(0,0,w,height)),('middle',(0,(h-height)//2,w,(h+height)//2)),('bottom',(0,h-height,w,h))]
    elif w>h*1.6:
        width=min(w,max(h,int(w*.42)));boxes=[('left',(0,0,width,h)),('middle',((w-width)//2,0,(w+width)//2,h)),('right',(w-width,0,w,h))]
    else:
        a,b=int(w*.58),int(h*.58);c,d=int(w*.42),int(h*.42)
        boxes=[('top-left',(0,0,a,b)),('top-right',(c,0,w,b)),('bottom-left',(0,d,a,h)),('bottom-right',(c,d,w,h))]
    result=[]
    for name,box in boxes[:count]:
        crop=image.crop(box);crop.thumbnail((1600,1600));out=io.BytesIO();crop.save(out,'JPEG',quality=90,optimize=True)
        if out.tell()>2*1024*1024: continue
        result.append({'region':name,'box':box,'data':base64.b64encode(out.getvalue()).decode('ascii')})
    json.dump(result,sys.stdout,separators=(',',':'))
except Exception:
    print('[]')
