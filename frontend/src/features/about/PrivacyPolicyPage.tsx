import { useEffect, useRef } from "react";
import { publicFeedbackUrl } from "../../routing";
import { PublicSiteFooter } from "../../components/PublicSiteFooter";
import "./privacy-policy.css";

export function PrivacyPolicyPage({ returnHash, signedIn = false }: { returnHash: string; signedIn?: boolean }) {
  const headingRef = useRef<HTMLHeadingElement>(null);

  useEffect(() => {
    const previousTitle = document.title;
    document.title = "隐私政策｜TuanTuan";
    window.scrollTo(0, 0);
    headingRef.current?.focus({ preventScroll: true });
    return () => { document.title = previousTitle; };
  }, []);

  return (
    <div className="privacy-policy-page">
      <main className="privacy-policy-content">
        <h1 ref={headingRef} tabIndex={-1}>隐私政策</h1>
        <p>本政策说明团团如何处理你的账号、对话和资料，以及你可以如何管理这些信息。</p>

        <section>
          <h2>账号与登录</h2>
          <p>注册时，团团使用你的邮箱识别账号，并以哈希形式保存密码。你可以自行设置昵称和头像。使用 QQ 登录或绑定时，团团保存用于识别该 QQ 账号的授权标识的哈希值。QQ 密码由 QQ 处理。</p>
          <p>团团通过浏览器会话存储维持登录，并使用登录来源地址限制频繁的失败尝试。浏览器会记住主题等偏好。若勾选「记住我」，浏览器还会保存登录邮箱。</p>
        </section>

        <section>
          <h2>对话、资料与存储</h2>
          <p>团团保存你提交的对话、上传的文件、资料库内容及生成的成果，以便在工作区中再次访问。自行在本机部署时，数据由本地服务保存。使用托管站点时，数据由该站点使用的服务保存。配置了外部文件存储时，相关文件会保存到该存储。</p>
        </section>

        <section>
          <h2>第三方服务</h2>
          <p>使用外部模型、联网搜索等功能时，团团会将完成该请求所需的提示词、相关对话、资料片段或文件发送给对应服务。第三方如何处理这些信息，以该服务的隐私政策为准。</p>
        </section>

        <section>
          <h2>管理你的信息</h2>
          <p>你可以在账号设置中修改昵称和密码、移除头像，也可以在工作区删除相应的对话与资料。取消勾选「记住我」可移除浏览器中保存的登录邮箱。</p>
          <p>如对本政策有疑问，或需要协助处理个人信息，请通过<a href={publicFeedbackUrl} target="_blank" rel="noopener noreferrer">帮助与反馈</a>联系我们。反馈页面是公开的，请勿在那里填写密码、密钥或私人资料。</p>
        </section>
      </main>
      <PublicSiteFooter links={[{ href: returnHash, label: signedIn ? "返回应用" : "返回登录" }]} />
    </div>
  );
}
